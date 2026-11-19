import request from 'supertest';
import { TX_LOCK_TIMEOUT_MS } from '../../src/config/transactions';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-228 · asistencia al partido contra PostgreSQL REAL (CONTRATO §5):
 * migración (tabla, FKs y su CASCADE), autorización, disponibilidad (con el
 * cierre REAL de SCRUM-197), lista (convocados o miembros), reemplazo, ausencia
 * de avisos y `lock_timeout` → 503.
 * Las carreras viven en attendance.concurrency.int.test.ts.
 */
const HOUR = 3600_000;
const NOT_FOUND = { status: 'error', message: 'Partido no encontrado' };

const PAST_SLOT_BASE_MS = Date.parse('2026-04-06T12:00:00.000Z');
let pastSlotSeq = 0;
function nextPastSlot(): Date {
  const slot = new Date(PAST_SLOT_BASE_MS + pastSlotSeq * 2 * HOUR);
  pastSlotSeq += 1;
  if (slot.getTime() + HOUR >= Date.now()) {
    throw new Error('se agotaron los bloques pasados de la suite');
  }
  return slot;
}

interface PlayerView {
  userId: string;
  name: string;
  role: string | null;
  attended: boolean | null;
}

describeIntegration('Asistencia al partido (SCRUM-228, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  /** Jugadores extra del equipo A (el del capitán que propone). */
  let playerA1: IntUser;
  let playerA2: IntUser;

  beforeEach(async () => {
    await resetDatabase();
    app = createIntegrationApp();
    world = await seedWorld();
    playerA1 = await createUser('a1@int.fenix.test');
    playerA2 = await createUser('a2@int.fenix.test');
    await prisma.teamMember.createMany({
      data: [
        { teamId: world.proposerTeamId, userId: playerA1.id, role: 'jugador' },
        { teamId: world.proposerTeamId, userId: playerA2.id, role: 'jugador' },
      ],
    });
  });

  afterAll(async () => {
    await resetDatabase();
  });

  const url = (matchId: string): string => `/api/matches/${matchId}/attendance`;
  const get = (user: IntUser, matchId: string, query = ''): request.Test =>
    request(app).get(`${url(matchId)}${query}`).set('Authorization', bearerFor(user));
  const put = (user: IntUser, matchId: string, body: object): request.Test =>
    request(app).put(url(matchId)).set('Authorization', bearerFor(user)).send(body);
  const report = (user: IntUser, matchId: string, body: object): request.Test =>
    request(app).put(`/api/matches/${matchId}/result`).set('Authorization', bearerFor(user)).send(body);
  const came = (user: IntUser): { userId: string; attended: boolean } => ({ userId: user.id, attended: true });
  const missed = (user: IntUser): { userId: string; attended: boolean } => ({ userId: user.id, attended: false });

  /** Confirmado que ya terminó (bloque pasado propio). */
  const finished = (): Promise<string> => insertMatch(world, { status: 'confirmado', startAt: nextPastSlot() });

  const byUser = <T extends { userId: string }>(rows: T[]): T[] => [...rows].sort((a, b) => (a.userId < b.userId ? -1 : 1));

  async function rowsOf(matchId: string, teamId = world.proposerTeamId): Promise<{ userId: string; attended: boolean }[]> {
    return prisma.matchAttendance.findMany({
      where: { matchId, teamId },
      select: { userId: true, attended: true },
      orderBy: { userId: 'asc' },
    });
  }

  describe('migración match_attendance', () => {
    it('está aplicada; PK compuesta, índice de la FK y las dos FKs (ninguna a "Team")', async () => {
      const applied = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
        SELECT finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_match_attendance'`;
      expect(applied).toHaveLength(1);
      expect(applied[0].finished_at).not.toBeNull();

      const constraints = await prisma.$queryRaw<{ conname: string; contype: string; target: string | null }[]>`
        SELECT c.conname, c.contype::text AS contype, f.relname::text AS target
        FROM pg_constraint c
        LEFT JOIN pg_class f ON f.oid = c.confrelid
        WHERE c.conrelid = 'match_attendance'::regclass
        ORDER BY c.conname`;
      expect(constraints).toEqual([
        { conname: 'match_attendance_matchId_teamId_fkey', contype: 'f', target: 'match_teams' },
        { conname: 'match_attendance_pkey', contype: 'p', target: null },
        { conname: 'match_attendance_teamId_userId_fkey', contype: 'f', target: 'TeamMember' },
      ]);
      const toTeam = await prisma.$queryRaw<{ conname: string }[]>`
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'match_attendance'::regclass AND contype = 'f' AND confrelid = '"Team"'::regclass`;
      expect(toTeam).toEqual([]);
      const indexes = await prisma.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes WHERE tablename = 'match_attendance' ORDER BY indexname`;
      expect(indexes.map((row) => row.indexname)).toEqual(['match_attendance_pkey', 'match_attendance_teamId_userId_idx']);
      const column = await prisma.$queryRaw<{ data_type: string; is_nullable: string }[]>`
        SELECT data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'match_attendance' AND column_name = 'attended'`;
      expect(column).toEqual([{ data_type: 'boolean', is_nullable: 'NO' }]);
    });

    it('FKs: no se marca a quien no es miembro, ni por un equipo ajeno al partido; un jugador una sola vez', async () => {
      const matchId = await finished();
      const row = { matchId, teamId: world.proposerTeamId, userId: playerA1.id, attended: true };
      await expect(prisma.matchAttendance.create({ data: { ...row, userId: world.rivalPlayer.id } })).rejects.toMatchObject({ code: 'P2003' });
      const other = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
      await prisma.teamMember.create({ data: { teamId: other.id, userId: world.outsider.id, role: 'capitan' } });
      await expect(
        prisma.matchAttendance.create({ data: { ...row, teamId: other.id, userId: world.outsider.id } }),
      ).rejects.toMatchObject({ code: 'P2003' });
      await prisma.matchAttendance.create({ data: row });
      await expect(prisma.matchAttendance.create({ data: row })).rejects.toMatchObject({ code: 'P2002' });
    });

    it('CASCADE: al borrar la membresía (o el enlace del equipo con el partido) desaparece la asistencia', async () => {
      const matchId = await finished();
      await prisma.matchAttendance.createMany({
        data: [
          { matchId, teamId: world.proposerTeamId, userId: playerA1.id, attended: true },
          { matchId, teamId: world.proposerTeamId, userId: playerA2.id, attended: false },
        ],
      });
      await prisma.teamMember.delete({ where: { teamId_userId: { teamId: world.proposerTeamId, userId: playerA1.id } } });
      expect((await rowsOf(matchId)).map((r) => r.userId)).toEqual([playerA2.id]);
      await prisma.matchTeam.delete({ where: { matchId_teamId: { matchId, teamId: world.proposerTeamId } } });
      expect(await prisma.matchAttendance.count()).toBe(0);
    });
  });

  describe('flujo completo', () => {
    it('sin convocatoria: la lista son los miembros actuales (role null); el capitán marca, corrige y borra', async () => {
      const matchId = await finished();
      const empty = await get(world.proposer, matchId);
      expect(empty.status).toBe(200);
      expect(Object.keys(empty.body.data)).toEqual(['teamId', 'canEdit', 'saved', 'players', 'counts']);
      expect(empty.body.data).toMatchObject({ teamId: world.proposerTeamId, canEdit: true, saved: false, counts: { attended: 0, missed: 0 } });
      expect(byUser(empty.body.data.players as PlayerView[])).toEqual(
        byUser([
          { userId: world.proposer.id, name: world.proposer.email, role: null, attended: null },
          { userId: playerA1.id, name: playerA1.email, role: null, attended: null },
          { userId: playerA2.id, name: playerA2.email, role: null, attended: null },
        ]),
      );
      expect((empty.body.data.players as PlayerView[]).map((p) => Object.keys(p))).toEqual(
        Array(3).fill(['userId', 'name', 'role', 'attended']),
      );

      const saved = await put(world.proposer, matchId, { players: [came(world.proposer), came(playerA1), missed(playerA2)] });
      expect(saved.status).toBe(200);
      expect(saved.body.data).toMatchObject({ canEdit: true, saved: true, counts: { attended: 2, missed: 1 } });

      // Un jugador la ve en solo lectura, con lo mismo.
      const asPlayer = await get(playerA2, matchId);
      expect(asPlayer.body.data).toMatchObject({ canEdit: false, saved: true, counts: { attended: 2, missed: 1 } });
      expect(asPlayer.body.data.players).toEqual(saved.body.data.players);

      // Corregir después de guardar; quien no viene queda sin marcar.
      const corrected = await put(world.proposer, matchId, { players: [missed(playerA1), came(playerA2)] });
      expect(corrected.body.data.counts).toEqual({ attended: 1, missed: 1 });
      expect(await rowsOf(matchId)).toEqual(
        byUser([
          { userId: playerA1.id, attended: false },
          { userId: playerA2.id, attended: true },
        ]),
      );
      const captainRow = (corrected.body.data.players as PlayerView[]).find((p) => p.userId === world.proposer.id);
      expect(captainRow?.attended).toBeNull();

      const cleared = await put(world.proposer, matchId, { players: [] });
      expect(cleared.body.data).toMatchObject({ saved: false, counts: { attended: 0, missed: 0 } });
      expect(await prisma.matchAttendance.count({ where: { matchId } })).toBe(0);
    });

    it('con convocatoria: la lista son SOLO los convocados, titulares primero; un no convocado → 422 NOT_IN_LIST', async () => {
      const matchId = await finished();
      await prisma.matchCallup.createMany({
        data: [
          { matchId, teamId: world.proposerTeamId, userId: playerA1.id, role: 'banca' },
          { matchId, teamId: world.proposerTeamId, userId: world.proposer.id, role: 'titular' },
        ],
      });
      const view = (await get(world.proposer, matchId)).body.data;
      expect(view.players).toEqual([
        { userId: world.proposer.id, name: world.proposer.email, role: 'titular', attended: null },
        { userId: playerA1.id, name: playerA1.email, role: 'banca', attended: null },
      ]);

      const outside = await put(world.proposer, matchId, { players: [came(world.proposer), came(playerA2)] });
      expect(outside.status).toBe(422);
      expect(outside.body.errors).toEqual([
        { field: 'players', code: 'NOT_IN_LIST', message: 'Solo puedes marcar a jugadores de la lista de este partido' },
      ]);
      expect(await prisma.matchAttendance.count({ where: { matchId } })).toBe(0);

      const ok = await put(world.proposer, matchId, { players: [came(world.proposer), missed(playerA1)] });
      expect(ok.body.data.players).toEqual([
        { userId: world.proposer.id, name: world.proposer.email, role: 'titular', attended: true },
        { userId: playerA1.id, name: playerA1.email, role: 'banca', attended: false },
      ]);
      // La convocatoria no se toca.
      expect(await prisma.matchCallup.count({ where: { matchId } })).toBe(2);
    });

    it('un 422 no deja la asistencia a medias', async () => {
      const matchId = await finished();
      await put(world.proposer, matchId, { players: [came(playerA1)] });
      const res = await put(world.proposer, matchId, { players: [missed(playerA1), came(playerA2), came(world.rivalPlayer)] });
      expect(res.status).toBe(422);
      expect(await rowsOf(matchId)).toEqual([{ userId: playerA1.id, attended: true }]);
    });

    it('hasta 100 jugadores en una sola escritura', async () => {
      const matchId = await finished();
      const extra = await Promise.all(Array.from({ length: 97 }, (_unused, i) => createUser(`p${i}@int.fenix.test`)));
      await prisma.teamMember.createMany({ data: extra.map((user) => ({ teamId: world.proposerTeamId, userId: user.id })) });
      const all = [world.proposer, playerA1, playerA2, ...extra].map((user, i) => (i % 4 === 0 ? missed(user) : came(user)));
      const res = await put(world.proposer, matchId, { players: all });
      expect(res.status).toBe(200);
      expect(res.body.data.players).toHaveLength(100);
      expect(res.body.data.counts).toEqual({ attended: 75, missed: 25 });
    });
  });

  describe('autorización', () => {
    it('solo la ve el propio equipo: el rival recibe la SUYA y, si pide la nuestra, el mismo 404', async () => {
      const matchId = await finished();
      await put(world.proposer, matchId, { players: [came(playerA1), missed(playerA2)] });
      for (const rival of [world.rivalCaptain, world.rivalPlayer]) {
        const own = await get(rival, matchId);
        expect(own.body.data).toMatchObject({ teamId: world.rivalTeamId, saved: false, counts: { attended: 0, missed: 0 } });
        for (const ours of [world.proposer, playerA1, playerA2]) {
          expect(JSON.stringify(own.body)).not.toContain(ours.id);
        }
        expect((await get(rival, matchId, `?teamId=${world.proposerTeamId}`)).body).toEqual(NOT_FOUND);
      }
      // Y la del rival es independiente.
      expect((await put(world.rivalCaptain, matchId, { players: [came(world.rivalPlayer)] })).status).toBe(200);
      expect(await rowsOf(matchId)).toHaveLength(2);
      expect(await rowsOf(matchId, world.rivalTeamId)).toEqual([{ userId: world.rivalPlayer.id, attended: true }]);
    });

    it('tercero, partido inexistente y teamId ajeno → el MISMO 404 en las dos rutas; nada escrito', async () => {
      const matchId = await finished();
      const attempts = [
        await get(world.outsider, matchId),
        await put(world.outsider, matchId, { players: [] }),
        await get(world.proposer, 'no-existe'),
        await put(world.proposer, 'no-existe', { players: [] }),
        await put(world.rivalCaptain, matchId, { teamId: world.proposerTeamId, players: [came(playerA1)] }),
      ];
      for (const res of attempts) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await prisma.matchAttendance.count()).toBe(0);
    });

    it('sin token → 401', async () => {
      const matchId = await finished();
      expect((await request(app).get(url(matchId))).status).toBe(401);
      expect((await request(app).put(url(matchId)).send({ players: [] })).status).toBe(401);
    });

    it('jugador frente a capitán: el jugador no guarda (403); el capitán rival no marca a los nuestros (422)', async () => {
      const matchId = await finished();
      expect((await put(playerA1, matchId, { players: [came(playerA1)] })).status).toBe(403);
      const foreign = await put(world.rivalCaptain, matchId, { players: [came(playerA1)] });
      expect(foreign.status).toBe(422);
      expect(foreign.body.errors[0].code).toBe('NOT_IN_LIST');
      expect(await prisma.matchAttendance.count()).toBe(0);
    });

    it('ex miembro: al quitarlo del equipo su marca desaparece, recibe 404 y no revive si vuelve a entrar', async () => {
      const matchId = await finished();
      await put(world.proposer, matchId, { players: [came(playerA1), missed(playerA2)] });
      const removed = await request(app)
        .delete(`/api/teams/${world.proposerTeamId}/members/${playerA1.id}`)
        .set('Authorization', bearerFor(world.proposer));
      expect(removed.status).toBe(204);

      expect((await get(playerA1, matchId)).body).toEqual(NOT_FOUND);
      const view = (await get(world.proposer, matchId)).body.data;
      expect((view.players as PlayerView[]).map((p) => p.userId)).not.toContain(playerA1.id);
      expect(view.counts).toEqual({ attended: 0, missed: 1 });
      expect((await put(world.proposer, matchId, { players: [came(playerA1)] })).status).toBe(422);

      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: playerA1.id } });
      const back = (await get(playerA1, matchId)).body.data;
      expect((back.players as PlayerView[]).find((p) => p.userId === playerA1.id)?.attended).toBeNull();
    });

    it('capitanía transferida: el capitán anterior deja de poder guardar (403) y el nuevo sí', async () => {
      const matchId = await finished();
      const transfer = await request(app)
        .patch(`/api/teams/${world.proposerTeamId}/members/${playerA1.id}`)
        .set('Authorization', bearerFor(world.proposer))
        .send({ role: 'capitan' });
      expect(transfer.status).toBe(200);
      expect((await put(world.proposer, matchId, { players: [] })).status).toBe(403);
      expect((await get(world.proposer, matchId)).body.data.canEdit).toBe(false);
      const res = await put(playerA1, matchId, { players: [came(world.proposer)] });
      expect(res.status).toBe(200);
      expect(res.body.data.canEdit).toBe(true);
    });

    it('miembro de los dos equipos: sin teamId → 400 TEAM_REQUIRED; con teamId ve solo la de ese equipo', async () => {
      const matchId = await finished();
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: world.rivalPlayer.id } });
      const res = await get(world.rivalPlayer, matchId);
      expect(res.status).toBe(400);
      expect(res.body.errors[0]).toMatchObject({ field: 'teamId', code: 'TEAM_REQUIRED' });
      expect((await get(world.rivalPlayer, matchId, `?teamId=${world.rivalTeamId}`)).body.data.teamId).toBe(world.rivalTeamId);
      expect((await get(world.rivalPlayer, matchId, `?teamId=${world.proposerTeamId}`)).body.data.teamId).toBe(world.proposerTeamId);
    });
  });

  describe('disponibilidad (confirmado, terminado y no cerrado como "no se jugó")', () => {
    const expectNotAvailable = (res: request.Response): void => {
      expect(res.status).toBe(409);
      expect(res.body.errors[0]).toMatchObject({ field: 'match', code: 'ATTENDANCE_NOT_AVAILABLE' });
    };

    it('confirmado que todavía no se juega → 409 en GET y PUT', async () => {
      const matchId = await insertMatch(world, { status: 'confirmado' });
      expectNotAvailable(await get(world.proposer, matchId));
      expectNotAvailable(await put(world.proposer, matchId, { players: [came(playerA1)] }));
      expect(await prisma.matchAttendance.count()).toBe(0);
    });

    it.each([['propuesto'], ['rechazado'], ['cancelado']])('partido %s con la hora ya pasada → 409 en GET y PUT', async (status) => {
      const matchId = await insertMatch(world, { status, startAt: nextPastSlot() });
      expectNotAvailable(await get(world.proposer, matchId));
      expectNotAvailable(await put(world.proposer, matchId, { players: [came(playerA1)] }));
      expect(await prisma.matchAttendance.count()).toBe(0);
    });

    it('cierre real de SCRUM-197: sin reportes, con un reporte y en disputa sigue disponible; cerrado como jugado también', async () => {
      const matchId = await finished();
      expect((await put(world.proposer, matchId, { players: [came(playerA1)] })).status).toBe(200);
      expect((await report(world.proposer, matchId, { home: 2, away: 1 })).body.data.closure.status).toBe('WAITING_RIVAL');
      expect((await get(world.proposer, matchId)).status).toBe(200);
      expect((await report(world.rivalCaptain, matchId, { home: 0, away: 0 })).body.data.closure.status).toBe('DISPUTED');
      expect((await put(world.proposer, matchId, { players: [came(playerA1), missed(playerA2)] })).status).toBe(200);
      expect((await report(world.rivalCaptain, matchId, { home: 2, away: 1 })).body.data.closure.status).toBe('PLAYED');
      expect((await get(playerA1, matchId)).body.data.counts).toEqual({ attended: 1, missed: 1 });
      expect((await put(world.proposer, matchId, { players: [came(playerA1), came(playerA2)] })).status).toBe(200);
    });

    it('cierre real como "no se jugó": deja de estar disponible en GET y PUT, para los dos equipos; lo guardado no se toca', async () => {
      const matchId = await finished();
      await put(world.proposer, matchId, { players: [came(playerA1)] });
      await report(world.proposer, matchId, { notPlayed: true });
      expect((await get(world.proposer, matchId)).status).toBe(200); // falta el otro capitán: todavía no está cerrado
      expect((await report(world.rivalCaptain, matchId, { notPlayed: true })).body.data.closure.status).toBe('NOT_PLAYED');
      for (const user of [world.proposer, playerA1, world.rivalCaptain]) {
        expectNotAvailable(await get(user, matchId));
      }
      expectNotAvailable(await put(world.proposer, matchId, { players: [missed(playerA1)] }));
      expectNotAvailable(await put(world.rivalCaptain, matchId, { players: [] }));
      expect(await rowsOf(matchId)).toEqual([{ userId: playerA1.id, attended: true }]);
    });

    it('el 404 va antes que el 409: un tercero no aprende el estado del partido', async () => {
      const matchId = await insertMatch(world, { status: 'confirmado' });
      expect((await get(world.outsider, matchId)).body).toEqual(NOT_FOUND);
    });
  });

  describe('sin efectos fuera de la asistencia', () => {
    it('guardar, corregir y borrar no crea notificaciones ni publicaciones, ni cambia el partido ni el cierre', async () => {
      const matchId = await finished();
      const before = await prisma.match.findUniqueOrThrow({ where: { id: matchId } });
      await put(world.proposer, matchId, { players: [came(world.proposer), came(playerA1), missed(playerA2)] });
      await put(world.proposer, matchId, { players: [missed(playerA1)] });
      await put(world.rivalCaptain, matchId, { players: [missed(world.rivalPlayer)] });
      await put(world.proposer, matchId, { players: [] });
      expect(await prisma.notification.count()).toBe(0);
      expect(await prisma.post.count()).toBe(0);
      expect(await prisma.matchResultReport.count()).toBe(0);
      expect(await prisma.match.findUniqueOrThrow({ where: { id: matchId } })).toEqual(before);
      // El detalle del partido no expone la asistencia.
      const detail = await request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.rivalCaptain));
      expect(JSON.stringify(detail.body)).not.toContain('attend');
    });
  });

  describe('locks', () => {
    /** Mantiene una transacción abierta con la sentencia dada hasta que se libere. */
    async function hold(sql: string, ...params: string[]): Promise<{ release: () => Promise<void> }> {
      let ready!: () => void;
      const taken = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let free!: () => void;
      const released = new Promise<void>((resolve) => {
        free = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe(sql, ...params);
          ready();
          await released;
        },
        { timeout: 30_000 },
      );
      await taken;
      return {
        release: async () => {
          free();
          await holder;
        },
      };
    }

    it('no toma locks de Team: con los dos equipos en FOR UPDATE de otra transacción, guardar y leer no esperan', async () => {
      const matchId = await finished();
      const lock = await hold(
        `SELECT "id" FROM "Team" WHERE "id" IN ($1, $2) ORDER BY "id" FOR UPDATE`,
        world.proposerTeamId,
        world.rivalTeamId,
      );
      try {
        const started = Date.now();
        expect((await put(world.proposer, matchId, { players: [came(playerA1), missed(playerA2)] })).status).toBe(200);
        expect((await get(playerA1, matchId)).status).toBe(200);
        expect(Date.now() - started).toBeLessThan(TX_LOCK_TIMEOUT_MS);
      } finally {
        await lock.release();
      }
    });

    it('lock_timeout: si el partido queda bloqueado más de lo tolerado → 503 con Retry-After, sin escribir (nunca 500)', async () => {
      const matchId = await finished();
      await prisma.matchAttendance.create({ data: { matchId, teamId: world.proposerTeamId, userId: playerA1.id, attended: true } });
      const lock = await hold(`SELECT "id" FROM "matches" WHERE "id" = $1 FOR UPDATE`, matchId);
      try {
        const res = await put(world.proposer, matchId, { players: [missed(playerA1), came(playerA2)] });
        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBeDefined();
      } finally {
        await lock.release();
      }
      expect(await rowsOf(matchId)).toEqual([{ userId: playerA1.id, attended: true }]);
    });
  });
});
