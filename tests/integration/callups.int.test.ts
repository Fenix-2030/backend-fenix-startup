import request from 'supertest';
import * as emitter from '../../src/modules/notifications/emitter';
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
  statusOf,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-226 · convocatoria del partido contra PostgreSQL REAL (CONTRATO §4):
 * migración (tabla, CHECK, FKs y su CASCADE), autorización, ventana, reemplazo
 * de la lista, respuesta, avisos MATCH_CALLUP / MATCH_CALLUP_DECLINED con el
 * shape del contrato, atomicidad (rollback) y `lock_timeout` → 503.
 * Las carreras viven en callups.concurrency.int.test.ts.
 */
const HOUR = 3600_000;
const NOT_FOUND = { status: 'error', message: 'Partido no encontrado' };

const PAST_SLOT_BASE_MS = Date.parse('2026-03-02T12:00:00.000Z');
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
  isCaptain: boolean;
  role: string;
  response: string | null;
  respondedAt: string | null;
}

describeIntegration('Convocatoria del partido (SCRUM-226, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  /** Jugadores extra del equipo A (el del capitán que propone). */
  let playerA1: IntUser;
  let playerA2: IntUser;

  beforeEach(async () => {
    jest.restoreAllMocks();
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
    jest.restoreAllMocks();
    await resetDatabase();
  });

  const url = (matchId: string): string => `/api/matches/${matchId}/callup`;
  const get = (user: IntUser, matchId: string, query = ''): request.Test =>
    request(app).get(`${url(matchId)}${query}`).set('Authorization', bearerFor(user));
  const put = (user: IntUser, matchId: string, body: object): request.Test =>
    request(app).put(url(matchId)).set('Authorization', bearerFor(user)).send(body);
  const respond = (user: IntUser, matchId: string, body: object): request.Test =>
    request(app).post(`${url(matchId)}/response`).set('Authorization', bearerFor(user)).send(body);
  const accept = (user: IntUser, matchId: string): request.Test =>
    request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', bearerFor(user));
  const titular = (user: IntUser): { userId: string; role: string } => ({ userId: user.id, role: 'titular' });
  const banca = (user: IntUser): { userId: string; role: string } => ({ userId: user.id, role: 'banca' });

  const confirmed = (): Promise<string> => insertMatch(world, { status: 'confirmado' });
  const proposed = (): Promise<string> => insertMatch(world, { status: 'propuesto' });

  async function callupNotes(): Promise<{ userId: string; type: string; actorId: string | null; teamId: string | null; matchId: string | null }[]> {
    return prisma.notification.findMany({
      where: { type: { startsWith: 'MATCH_CALLUP' } },
      select: { userId: true, type: true, actorId: true, teamId: true, matchId: true },
      orderBy: [{ type: 'asc' }, { userId: 'asc' }],
    });
  }

  const byUser = <T extends { userId: string }>(rows: T[]): T[] => [...rows].sort((a, b) => (a.userId < b.userId ? -1 : 1));

  describe('migración match_callups', () => {
    it('está aplicada; PK compuesta, índice de la FK y los dos CHECK', async () => {
      const applied = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
        SELECT finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_match_callups'`;
      expect(applied).toHaveLength(1);
      expect(applied[0].finished_at).not.toBeNull();

      const constraints = await prisma.$queryRaw<{ conname: string; contype: string; target: string | null }[]>`
        SELECT c.conname, c.contype::text AS contype, f.relname::text AS target
        FROM pg_constraint c
        LEFT JOIN pg_class f ON f.oid = c.confrelid
        WHERE c.conrelid = 'match_callups'::regclass
        ORDER BY c.conname`;
      expect(constraints).toEqual([
        { conname: 'match_callups_matchId_teamId_fkey', contype: 'f', target: 'match_teams' },
        { conname: 'match_callups_pkey', contype: 'p', target: null },
        { conname: 'match_callups_response_check', contype: 'c', target: null },
        { conname: 'match_callups_role_check', contype: 'c', target: null },
        { conname: 'match_callups_teamId_userId_fkey', contype: 'f', target: 'TeamMember' },
      ]);
      const indexes = await prisma.$queryRaw<{ indexname: string }[]>`
        SELECT indexname FROM pg_indexes WHERE tablename = 'match_callups' ORDER BY indexname`;
      expect(indexes.map((row) => row.indexname)).toEqual(['match_callups_pkey', 'match_callups_teamId_userId_idx']);
    });

    it('lección de SCRUM-192: NINGUNA FK de match_callups apunta a "Team"', async () => {
      const toTeam = await prisma.$queryRaw<{ conname: string }[]>`
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'match_callups'::regclass AND contype = 'f' AND confrelid = '"Team"'::regclass`;
      expect(toTeam).toEqual([]);
    });

    it('CHECK: rol fuera del enum, respuesta fuera del enum y respuesta sin fecha (o fecha sin respuesta) se rechazan', async () => {
      const matchId = await confirmed();
      const base = { matchId, teamId: world.proposerTeamId, userId: playerA1.id };
      await expect(prisma.matchCallup.create({ data: { ...base, role: 'suplente' } })).rejects.toThrow();
      await expect(
        prisma.matchCallup.create({ data: { ...base, role: 'titular', response: 'quizas', respondedAt: new Date() } }),
      ).rejects.toThrow();
      await expect(prisma.matchCallup.create({ data: { ...base, role: 'titular', response: 'voy' } })).rejects.toThrow();
      await expect(prisma.matchCallup.create({ data: { ...base, role: 'titular', respondedAt: new Date() } })).rejects.toThrow();
      await prisma.matchCallup.create({ data: { ...base, role: 'banca', response: 'no_puedo', respondedAt: new Date() } });
      expect(await prisma.matchCallup.count()).toBe(1);
    });

    it('FKs: no se convoca a quien no es miembro, ni por un equipo ajeno al partido; un jugador una sola vez', async () => {
      const matchId = await confirmed();
      const row = { matchId, teamId: world.proposerTeamId, userId: playerA1.id, role: 'titular' };
      // world.rivalPlayer no integra el equipo A.
      await expect(prisma.matchCallup.create({ data: { ...row, userId: world.rivalPlayer.id } })).rejects.toMatchObject({ code: 'P2003' });
      // Un tercer equipo que no juega este partido.
      const other = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
      await prisma.teamMember.create({ data: { teamId: other.id, userId: world.outsider.id, role: 'capitan' } });
      await expect(
        prisma.matchCallup.create({ data: { ...row, teamId: other.id, userId: world.outsider.id } }),
      ).rejects.toMatchObject({ code: 'P2003' });
      await prisma.matchCallup.create({ data: row });
      await expect(prisma.matchCallup.create({ data: row })).rejects.toMatchObject({ code: 'P2002' });
    });

    it('CASCADE: al borrar la membresía (o el enlace del equipo con el partido) desaparece la convocatoria', async () => {
      const matchId = await confirmed();
      await prisma.matchCallup.createMany({
        data: [
          { matchId, teamId: world.proposerTeamId, userId: playerA1.id, role: 'titular' },
          { matchId, teamId: world.proposerTeamId, userId: playerA2.id, role: 'banca' },
        ],
      });
      await prisma.teamMember.delete({ where: { teamId_userId: { teamId: world.proposerTeamId, userId: playerA1.id } } });
      expect((await prisma.matchCallup.findMany({ select: { userId: true } })).map((r) => r.userId)).toEqual([playerA2.id]);
      await prisma.matchTeam.delete({ where: { matchId_teamId: { matchId, teamId: world.proposerTeamId } } });
      expect(await prisma.matchCallup.count()).toBe(0);
    });
  });

  describe('flujo completo', () => {
    it('el capitán convoca, cada equipo ve SOLO la suya y los jugadores responden', async () => {
      const matchId = await confirmed();
      const saved = await put(world.proposer, matchId, { players: [titular(world.proposer), titular(playerA1), banca(playerA2)] });
      expect(saved.status).toBe(200);
      expect(Object.keys(saved.body.data)).toEqual(['teamId', 'teamName', 'canEdit', 'closed', 'players', 'counts', 'mine', 'notConvened']);
      expect(saved.body.data).toMatchObject({
        teamId: world.proposerTeamId,
        teamName: 'A',
        canEdit: true,
        closed: false,
        counts: { titulares: 2, banca: 1, voy: 0, noPuedo: 0, sinResponder: 3 },
        mine: { role: 'titular', response: null },
        notConvened: [],
      });

      const answered = await respond(playerA1, matchId, { response: 'voy' });
      expect(answered.status).toBe(200);
      expect(answered.body.data.mine).toEqual({ role: 'titular', response: 'voy' });
      expect((await respond(playerA2, matchId, { response: 'no_puedo' })).status).toBe(200);

      const captainView = (await get(world.proposer, matchId)).body.data;
      const players = byUser(captainView.players as PlayerView[]);
      expect(players.map((p) => Object.keys(p))).toEqual(
        Array(3).fill(['userId', 'name', 'isCaptain', 'role', 'response', 'respondedAt']),
      );
      expect(players).toEqual(
        byUser([
          { userId: world.proposer.id, name: world.proposer.email, isCaptain: true, role: 'titular', response: null, respondedAt: null },
          { userId: playerA1.id, name: playerA1.email, isCaptain: false, role: 'titular', response: 'voy', respondedAt: expect.any(String) },
          { userId: playerA2.id, name: playerA2.email, isCaptain: false, role: 'banca', response: 'no_puedo', respondedAt: expect.any(String) },
        ]),
      );
      // Titulares primero; la banca al final.
      expect((captainView.players as PlayerView[]).map((p) => p.role)).toEqual(['titular', 'titular', 'banca']);
      expect(captainView.counts).toEqual({ titulares: 2, banca: 1, voy: 1, noPuedo: 1, sinResponder: 1 });
      const respondedAt = players.find((p) => p.userId === playerA1.id)?.respondedAt as string;
      expect(new Date(respondedAt).toISOString()).toBe(respondedAt);
      expect(Math.abs(Date.parse(respondedAt) - Date.now())).toBeLessThan(60_000);

      // Jugador: misma lista, sin notConvened ni canEdit.
      const playerView = (await get(playerA2, matchId)).body.data;
      expect(playerView).toMatchObject({ canEdit: false, notConvened: null, mine: { role: 'banca', response: 'no_puedo' } });
      expect(playerView.players).toEqual(captainView.players);

      // El rival ve la SUYA (vacía) y nada de la nuestra.
      for (const rival of [world.rivalCaptain, world.rivalPlayer]) {
        const res = await get(rival, matchId);
        expect(res.body.data).toMatchObject({ teamId: world.rivalTeamId, teamName: 'B', players: [] });
        for (const ours of [world.proposer, playerA1, playerA2]) {
          expect(JSON.stringify(res.body)).not.toContain(ours.id);
        }
        expect((await get(rival, matchId, `?teamId=${world.proposerTeamId}`)).body).toEqual(NOT_FOUND);
      }
    });

    it('PUT reemplaza: quien sale pierde la fila, quien sigue conserva la respuesta, el rol cambia; [] vacía todo', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(playerA1), banca(playerA2)] });
      await respond(playerA1, matchId, { response: 'voy' });
      await respond(playerA2, matchId, { response: 'no_puedo' });
      const before = await prisma.matchCallup.findUniqueOrThrow({
        where: { matchId_teamId_userId: { matchId, teamId: world.proposerTeamId, userId: playerA1.id } },
      });

      const res = await put(world.proposer, matchId, { players: [banca(playerA1), titular(world.proposer)] });
      expect(res.status).toBe(200);
      const rows = await prisma.matchCallup.findMany({ where: { matchId }, orderBy: { userId: 'asc' } });
      expect(byUser(rows).map(({ userId, role, response }) => ({ userId, role, response }))).toEqual(
        byUser([
          { userId: playerA1.id, role: 'banca', response: 'voy' },
          { userId: world.proposer.id, role: 'titular', response: null },
        ]),
      );
      const after = rows.find((row) => row.userId === playerA1.id);
      expect(after?.respondedAt).toEqual(before.respondedAt);
      expect(after?.createdAt).toEqual(before.createdAt);
      expect(res.body.data.notConvened).toEqual([{ userId: playerA2.id, name: playerA2.email }]);

      // Volver a convocar a quien salió: entra sin respuesta (la anterior se fue con su fila).
      await put(world.proposer, matchId, { players: [banca(playerA1), titular(playerA2)] });
      expect((await get(playerA2, matchId)).body.data.mine).toEqual({ role: 'titular', response: null });

      expect((await put(world.proposer, matchId, { players: [] })).body.data.players).toEqual([]);
      expect(await prisma.matchCallup.count({ where: { matchId } })).toBe(0);
    });

    it('hasta 30 convocados en una sola escritura; el número 31 → 400', async () => {
      const matchId = await confirmed();
      const extra = await Promise.all(Array.from({ length: 28 }, (_unused, i) => createUser(`p${i}@int.fenix.test`)));
      await prisma.teamMember.createMany({ data: extra.map((user) => ({ teamId: world.proposerTeamId, userId: user.id })) });
      const thirty = [playerA1, playerA2, ...extra].map((user, i) => (i % 2 === 0 ? titular(user) : banca(user)));
      const res = await put(world.proposer, matchId, { players: thirty });
      expect(res.status).toBe(200);
      expect(res.body.data.counts).toMatchObject({ titulares: 15, banca: 15, sinResponder: 30 });
      expect(res.body.data.notConvened).toEqual([{ userId: world.proposer.id, name: world.proposer.email }]);
      expect(await prisma.notification.count({ where: { type: 'MATCH_CALLUP', matchId } })).toBe(30);
      expect((await put(world.proposer, matchId, { players: [...thirty, titular(world.proposer)] })).status).toBe(400);
    });
  });

  describe('autorización', () => {
    it('tercero, partido inexistente y teamId ajeno → el MISMO 404 en las tres rutas; nada escrito', async () => {
      const matchId = await confirmed();
      const attempts = [
        await get(world.outsider, matchId),
        await put(world.outsider, matchId, { players: [] }),
        await respond(world.outsider, matchId, { response: 'voy' }),
        await get(world.proposer, 'no-existe'),
        await put(world.proposer, 'no-existe', { players: [] }),
        await respond(world.proposer, 'no-existe', { response: 'voy' }),
        await put(world.rivalCaptain, matchId, { teamId: world.proposerTeamId, players: [titular(playerA1)] }),
        await respond(world.rivalPlayer, matchId, { teamId: world.proposerTeamId, response: 'voy' }),
      ];
      for (const res of attempts) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect(await prisma.matchCallup.count()).toBe(0);
    });

    it('sin token → 401', async () => {
      const matchId = await confirmed();
      expect((await request(app).get(url(matchId))).status).toBe(401);
      expect((await request(app).put(url(matchId)).send({ players: [] })).status).toBe(401);
      expect((await request(app).post(`${url(matchId)}/response`).send({ response: 'voy' })).status).toBe(401);
    });

    it('jugador frente a capitán: el jugador no guarda (403) y no ve notConvened; el capitán rival no convoca a los nuestros (422)', async () => {
      const matchId = await confirmed();
      const denied = await put(playerA1, matchId, { players: [titular(playerA1)] });
      expect(denied.status).toBe(403);
      expect((await get(playerA1, matchId)).body.data).toMatchObject({ canEdit: false, notConvened: null });
      const foreign = await put(world.rivalCaptain, matchId, { players: [titular(playerA1)] });
      expect(foreign.status).toBe(422);
      expect(foreign.body.errors[0].code).toBe('NOT_A_MEMBER');
      expect(await prisma.matchCallup.count()).toBe(0);
    });

    it('ex miembro: al quitarlo del equipo no aparece ni cuenta, recibe 404 y no revive si vuelve a entrar', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(playerA1), banca(playerA2)] });
      await respond(playerA1, matchId, { response: 'voy' });

      const removed = await request(app)
        .delete(`/api/teams/${world.proposerTeamId}/members/${playerA1.id}`)
        .set('Authorization', bearerFor(world.proposer));
      expect(removed.status).toBe(204);

      expect((await get(playerA1, matchId)).body).toEqual(NOT_FOUND);
      expect((await respond(playerA1, matchId, { response: 'no_puedo' })).body).toEqual(NOT_FOUND);
      const view = (await get(world.proposer, matchId)).body.data;
      expect(view.players.map((p: PlayerView) => p.userId)).toEqual([playerA2.id]);
      expect(view.counts).toEqual({ titulares: 0, banca: 1, voy: 0, noPuedo: 0, sinResponder: 1 });
      expect(view.notConvened.map((p: { userId: string }) => p.userId)).toEqual([world.proposer.id]);
      // Ya no se lo puede convocar.
      expect((await put(world.proposer, matchId, { players: [titular(playerA1)] })).status).toBe(422);

      // Vuelve al equipo: NO reaparece convocado ni con su respuesta anterior.
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: playerA1.id } });
      const back = (await get(playerA1, matchId)).body.data;
      expect(back.mine).toBeNull();
      expect(back.players.map((p: PlayerView) => p.userId)).toEqual([playerA2.id]);
      expect((await respond(playerA1, matchId, { response: 'voy' })).body.errors[0].code).toBe('NOT_CONVENED');
    });

    it('capitanía transferida: el capitán anterior deja de poder guardar (403) y el nuevo sí; isCaptain sigue al capitán actual', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(world.proposer), titular(playerA1)] });
      const transfer = await request(app)
        .patch(`/api/teams/${world.proposerTeamId}/members/${playerA1.id}`)
        .set('Authorization', bearerFor(world.proposer))
        .send({ role: 'capitan' });
      expect(transfer.status).toBe(200);
      expect((await put(world.proposer, matchId, { players: [] })).status).toBe(403);
      const res = await put(playerA1, matchId, { players: [titular(world.proposer), banca(playerA1)] });
      expect(res.status).toBe(200);
      const captains = (res.body.data.players as PlayerView[]).filter((p) => p.isCaptain).map((p) => p.userId);
      expect(captains).toEqual([playerA1.id]);
      expect((await get(world.proposer, matchId)).body.data).toMatchObject({ canEdit: false, notConvened: null });
    });

    it('miembro de los dos equipos: sin teamId → 400 TEAM_REQUIRED; con teamId actúa solo por ese equipo', async () => {
      const matchId = await confirmed();
      // world.rivalPlayer (jugador de B) entra también al equipo A.
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: world.rivalPlayer.id } });
      await put(world.proposer, matchId, { players: [titular(world.rivalPlayer)] });
      await put(world.rivalCaptain, matchId, { players: [banca(world.rivalPlayer)] });

      for (const res of [await get(world.rivalPlayer, matchId), await respond(world.rivalPlayer, matchId, { response: 'voy' })]) {
        expect(res.status).toBe(400);
        expect(res.body.errors[0]).toMatchObject({ field: 'teamId', code: 'TEAM_REQUIRED' });
      }
      const asA = await respond(world.rivalPlayer, matchId, { response: 'voy', teamId: world.proposerTeamId });
      expect(asA.body.data).toMatchObject({ teamId: world.proposerTeamId, mine: { role: 'titular', response: 'voy' } });
      const asB = await get(world.rivalPlayer, matchId, `?teamId=${world.rivalTeamId}`);
      expect(asB.body.data).toMatchObject({ teamId: world.rivalTeamId, mine: { role: 'banca', response: null } });
    });
  });

  describe('ventana (propuesto o confirmado, y sin empezar)', () => {
    it.each([['rechazado'], ['cancelado']])('partido %s → 409 CALLUP_CLOSED al guardar y al responder; GET closed: true', async (status) => {
      const matchId = await proposed();
      await put(world.proposer, matchId, { players: [titular(playerA1)] });
      await prisma.match.update({ where: { id: matchId }, data: { status } });
      for (const res of [
        await put(world.proposer, matchId, { players: [] }),
        await respond(playerA1, matchId, { response: 'voy' }),
      ]) {
        expect(res.status).toBe(409);
        expect(res.body.errors[0]).toMatchObject({ field: 'match', code: 'CALLUP_CLOSED' });
      }
      expect((await get(world.proposer, matchId)).body.data).toMatchObject({ closed: true, canEdit: false });
      expect(await prisma.matchCallup.count({ where: { matchId, response: null } })).toBe(1);
    });

    it.each([['confirmado'], ['propuesto']])('partido %s que ya empezó → 409 CALLUP_CLOSED; la convocatoria se sigue leyendo', async (status) => {
      const matchId = await insertMatch(world, { status, startAt: nextPastSlot() });
      await prisma.matchCallup.create({ data: { matchId, teamId: world.proposerTeamId, userId: playerA1.id, role: 'titular' } });
      expect((await put(world.proposer, matchId, { players: [] })).body.errors[0].code).toBe('CALLUP_CLOSED');
      expect((await respond(playerA1, matchId, { response: 'voy' })).body.errors[0].code).toBe('CALLUP_CLOSED');
      const view = (await get(playerA1, matchId)).body.data;
      expect(view).toMatchObject({ closed: true, canEdit: false, mine: { role: 'titular', response: null } });
      expect(await prisma.matchCallup.count({ where: { matchId } })).toBe(1);
    });

    it('partido propuesto y sin empezar → se convoca y se responde', async () => {
      const matchId = await proposed();
      expect((await put(world.proposer, matchId, { players: [titular(playerA1)] })).status).toBe(200);
      expect((await respond(playerA1, matchId, { response: 'voy' })).status).toBe(200);
    });
  });

  describe('avisos', () => {
    it('partido confirmado: MATCH_CALLUP a cada recién convocado, con el shape del contrato; no al capitán; sin duplicar al re-guardar', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(world.proposer), titular(playerA1)] });
      await put(world.proposer, matchId, { players: [banca(world.proposer), banca(playerA1)] });
      expect(await callupNotes()).toEqual([
        { userId: playerA1.id, type: 'MATCH_CALLUP', actorId: world.proposer.id, teamId: null, matchId },
      ]);
      await put(world.proposer, matchId, { players: [banca(world.proposer), banca(playerA1), titular(playerA2)] });
      expect((await callupNotes()).map((n) => n.userId).sort()).toEqual([playerA1.id, playerA2.id].sort());

      const list = await request(app).get('/api/notifications').set('Authorization', bearerFor(playerA1));
      expect(list.body.data.items).toEqual([
        {
          id: expect.any(String),
          type: 'MATCH_CALLUP',
          category: 'partidos',
          read: false,
          createdAt: expect.any(String),
          actor: { name: world.proposer.email },
          actorCount: 1,
          team: null,
          match: { id: matchId, homeTeamName: 'A', awayTeamName: 'B', startAt: expect.any(String), venueName: 'Cancha Int' },
          post: null,
          comment: null,
        },
      ]);
      const unread = await request(app).get('/api/notifications/unread-count').set('Authorization', bearerFor(playerA1));
      expect(unread.body.data).toEqual({ total: 1, byCategory: { partidos: 1, muro: 0, equipo: 0 } });
    });

    it('convocatoria armada con el partido propuesto: nadie recibe aviso hasta que el rival acepta; entonces todos los convocados, una vez', async () => {
      const matchId = await proposed();
      await put(world.proposer, matchId, { players: [titular(world.proposer), titular(playerA1), banca(playerA2)] });
      await put(world.rivalCaptain, matchId, { players: [titular(world.rivalCaptain), banca(world.rivalPlayer)] });
      expect(await callupNotes()).toEqual([]);

      const accepted = await accept(world.rivalCaptain, matchId);
      expect(accepted.status).toBe(200);
      expect(byUser(await callupNotes())).toEqual(
        byUser([
          { userId: playerA1.id, type: 'MATCH_CALLUP', actorId: world.proposer.id, teamId: null, matchId },
          { userId: playerA2.id, type: 'MATCH_CALLUP', actorId: world.proposer.id, teamId: null, matchId },
          { userId: world.rivalPlayer.id, type: 'MATCH_CALLUP', actorId: world.rivalCaptain.id, teamId: null, matchId },
        ]),
      );
      // Ni quien acepta ni el capitán que se convocó a sí mismo.
      const recipients = (await callupNotes()).map((n) => n.userId);
      expect(recipients).not.toContain(world.rivalCaptain.id);
      expect(recipients).not.toContain(world.proposer.id);

      // Volver a guardar la misma lista ya confirmada no repite; rechazar otro partido no avisa.
      await put(world.proposer, matchId, { players: [titular(world.proposer), titular(playerA1), banca(playerA2)] });
      expect(await callupNotes()).toHaveLength(3);
      const other = await proposed();
      await put(world.proposer, other, { players: [titular(playerA1)] });
      await request(app).post(`/api/matches/${other}/reject`).set('Authorization', bearerFor(world.rivalCaptain));
      expect(await callupNotes()).toHaveLength(3);
    });

    it('"no_puedo" → MATCH_CALLUP_DECLINED al capitán actual con el shape del contrato; idempotente; no reordena', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(playerA1), banca(playerA2)] });
      await prisma.notification.deleteMany({});
      expect((await respond(playerA1, matchId, { response: 'no_puedo' })).status).toBe(200);
      const first = await prisma.matchCallup.findUniqueOrThrow({
        where: { matchId_teamId_userId: { matchId, teamId: world.proposerTeamId, userId: playerA1.id } },
      });
      expect((await respond(playerA1, matchId, { response: 'no_puedo' })).status).toBe(200);
      const second = await prisma.matchCallup.findUniqueOrThrow({
        where: { matchId_teamId_userId: { matchId, teamId: world.proposerTeamId, userId: playerA1.id } },
      });
      expect(second.respondedAt).toEqual(first.respondedAt);
      expect(second.role).toBe('titular');
      expect(await callupNotes()).toEqual([
        { userId: world.proposer.id, type: 'MATCH_CALLUP_DECLINED', actorId: playerA1.id, teamId: null, matchId },
      ]);
      const list = await request(app).get('/api/notifications?category=partidos').set('Authorization', bearerFor(world.proposer));
      expect(list.body.data.items[0]).toMatchObject({
        type: 'MATCH_CALLUP_DECLINED',
        category: 'partidos',
        actor: { name: playerA1.email },
        team: null,
        match: { id: matchId, homeTeamName: 'A', awayTeamName: 'B' },
      });
      // Cambiar a "voy" no avisa; volver a "no_puedo" es un evento nuevo.
      await respond(playerA1, matchId, { response: 'voy' });
      expect(await callupNotes()).toHaveLength(1);
      await respond(playerA1, matchId, { response: 'no_puedo' });
      expect(await callupNotes()).toHaveLength(2);
      // El capitán que responde por sí mismo no se avisa.
      await put(world.proposer, matchId, { players: [titular(world.proposer)] });
      await respond(world.proposer, matchId, { response: 'no_puedo' });
      expect((await callupNotes()).filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toHaveLength(2);
    });
  });

  describe('atomicidad', () => {
    it('si el aviso falla al guardar, se revierte la convocatoria completa (500, nada escrito)', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(playerA1)] });
      const boom = jest.spyOn(emitter, 'notifyMany').mockRejectedValueOnce(new Error('boom'));
      const res = await put(world.proposer, matchId, { players: [banca(playerA1), titular(playerA2)] });
      expect(res.status).toBe(500);
      expect(boom).toHaveBeenCalledTimes(1);
      const rows = await prisma.matchCallup.findMany({ where: { matchId } });
      expect(rows.map(({ userId, role }) => ({ userId, role }))).toEqual([{ userId: playerA1.id, role: 'titular' }]);
    });

    it('si el aviso falla al responder, la respuesta no queda (500)', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(playerA1)] });
      jest.spyOn(emitter, 'notifyTeamCaptain').mockRejectedValueOnce(new Error('boom'));
      expect((await respond(playerA1, matchId, { response: 'no_puedo' })).status).toBe(500);
      expect(await prisma.matchCallup.count({ where: { matchId, response: null } })).toBe(1);
      expect((await respond(playerA1, matchId, { response: 'no_puedo' })).status).toBe(200);
    });

    it('si el aviso de convocatoria falla al aceptar, el partido sigue propuesto y no queda ningún aviso', async () => {
      const matchId = await proposed();
      await put(world.proposer, matchId, { players: [titular(playerA1)] });
      jest.spyOn(emitter, 'notifyMany').mockRejectedValueOnce(new Error('boom'));
      expect((await accept(world.rivalCaptain, matchId)).status).toBe(500);
      expect(await statusOf(matchId)).toBe('propuesto');
      expect(await prisma.notification.count()).toBe(0);
      expect((await accept(world.rivalCaptain, matchId)).status).toBe(200);
      expect((await callupNotes()).map((n) => n.userId)).toEqual([playerA1.id]);
    });

    it('un 422 NOT_A_MEMBER no deja la lista a medias', async () => {
      const matchId = await confirmed();
      await put(world.proposer, matchId, { players: [titular(playerA1)] });
      const res = await put(world.proposer, matchId, { players: [titular(playerA2), banca(world.rivalPlayer)] });
      expect(res.status).toBe(422);
      expect((await prisma.matchCallup.findMany({ where: { matchId } })).map((row) => row.userId)).toEqual([playerA1.id]);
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

    it('no toma locks de Team: con los dos equipos en FOR UPDATE de otra transacción, guardar, responder y leer no esperan', async () => {
      const matchId = await confirmed();
      const lock = await hold(
        `SELECT "id" FROM "Team" WHERE "id" IN ($1, $2) ORDER BY "id" FOR UPDATE`,
        world.proposerTeamId,
        world.rivalTeamId,
      );
      try {
        const started = Date.now();
        expect((await put(world.proposer, matchId, { players: [titular(playerA1), banca(playerA2)] })).status).toBe(200);
        expect((await respond(playerA1, matchId, { response: 'no_puedo' })).status).toBe(200);
        expect((await get(world.proposer, matchId)).status).toBe(200);
        expect(Date.now() - started).toBeLessThan(TX_LOCK_TIMEOUT_MS);
      } finally {
        await lock.release();
      }
      expect((await callupNotes()).map((n) => n.type)).toEqual(['MATCH_CALLUP', 'MATCH_CALLUP', 'MATCH_CALLUP_DECLINED']);
    });

    it('el lock del partido es compartido: con la fila en FOR SHARE de otra transacción, guardar y responder no esperan', async () => {
      const matchId = await confirmed();
      const lock = await hold(`SELECT "id" FROM "matches" WHERE "id" = $1 FOR SHARE`, matchId);
      try {
        const started = Date.now();
        expect((await put(world.proposer, matchId, { players: [titular(playerA1)] })).status).toBe(200);
        expect((await respond(playerA1, matchId, { response: 'voy' })).status).toBe(200);
        expect(Date.now() - started).toBeLessThan(TX_LOCK_TIMEOUT_MS);
      } finally {
        await lock.release();
      }
    });

    it('lock_timeout: si el partido queda bloqueado más de lo tolerado → 503 con Retry-After, sin escribir (nunca 500)', async () => {
      const matchId = await confirmed();
      await prisma.matchCallup.create({ data: { matchId, teamId: world.proposerTeamId, userId: playerA1.id, role: 'titular' } });
      const lock = await hold(`SELECT "id" FROM "matches" WHERE "id" = $1 FOR UPDATE`, matchId);
      try {
        const [saved, answered] = await Promise.all([
          put(world.proposer, matchId, { players: [titular(playerA2)] }),
          respond(playerA1, matchId, { response: 'voy' }),
        ]);
        for (const res of [saved, answered]) {
          expect(res.status).toBe(503);
          expect(res.headers['retry-after']).toBeDefined();
        }
      } finally {
        await lock.release();
      }
      const rows = await prisma.matchCallup.findMany({ where: { matchId } });
      expect(rows.map(({ userId, response }) => ({ userId, response }))).toEqual([{ userId: playerA1.id, response: null }]);
    });
  });
});
