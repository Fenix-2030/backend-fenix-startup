import request from 'supertest';
import { headToHeadSql } from '../../src/modules/matches/headToHeadQuery';
import { SERVICE_BUSY_MESSAGE } from '../../src/utils/prismaErrors';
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
 * SCRUM-197 (cierre del partido, match-path + security) contra PostgreSQL REAL:
 * migración y CHECKs, flujo de doble confirmación, disputa y corrección,
 * carreras de reportes simultáneos (sin doble cierre, sin deadlock, sin 500),
 * un cerrado no se cancela (API y base), cara a cara y pendingResult.
 * Reloj real: los partidos se insertan ya terminados (fechas pasadas), cada uno
 * en su propio bloque para no chocar con `matches_venue_no_overlap`.
 */
const RACE_ITERATIONS = 20;
const HOUR = 3600_000;

interface ClosureBody {
  status: string;
  myReport: unknown;
  rivalReport: unknown;
  result: { home: number; away: number } | null;
}

const PAST_SLOT_BASE_MS = Date.parse('2026-03-01T12:00:00.000Z');
let pastSlotSeq = 0;
function nextPastSlot(): Date {
  const slot = new Date(PAST_SLOT_BASE_MS + pastSlotSeq * 2 * HOUR);
  pastSlotSeq += 1;
  if (slot.getTime() + HOUR >= Date.now()) {
    throw new Error('se agotaron los bloques pasados de la suite');
  }
  return slot;
}

describeIntegration('Cierre del partido (SCRUM-197, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  let proposerPlayer: IntUser;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
    proposerPlayer = await createUser('k@int.fenix.test');
    await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: proposerPlayer.id, role: 'jugador' } });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  /** Partido confirmado y ya terminado (A proponente, B rival). */
  function finishedMatch(status = 'confirmado'): Promise<string> {
    return insertMatch(world, { status, startAt: nextPastSlot() });
  }

  function put(user: IntUser, matchId: string, body: object): request.Test {
    return request(app).put(`/api/matches/${matchId}/result`).set('Authorization', bearerFor(user)).send(body);
  }

  function detail(user: IntUser, matchId: string): request.Test {
    return request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(user));
  }

  function closureRow(matchId: string) {
    return prisma.match.findUnique({
      where: { id: matchId },
      select: { status: true, closureStatus: true, resultHome: true, resultAway: true, closedAt: true },
    });
  }

  function reportsOf(matchId: string) {
    return prisma.matchResultReport.findMany({ where: { matchId }, orderBy: { teamId: 'asc' } });
  }

  async function sqlState(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      await fn();
    } catch (err) {
      const meta = (err as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
      return meta?.driverAdapterError?.cause?.originalCode ?? (err as { code?: unknown }).code;
    }
    return 'sin error';
  }

  describe('migración match_closure', () => {
    it('está registrada y aplicada; columnas nuevas nullable y sin default', async () => {
      const rows = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
        SELECT finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_match_closure'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].finished_at).not.toBeNull();
      const columns = await prisma.$queryRaw<{ column_name: string; is_nullable: string; column_default: string | null }[]>`
        SELECT column_name, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'matches' AND column_name IN ('closureStatus', 'resultHome', 'resultAway', 'closedAt')
        ORDER BY column_name`;
      expect(columns).toEqual([
        { column_name: 'closedAt', is_nullable: 'YES', column_default: null },
        { column_name: 'closureStatus', is_nullable: 'YES', column_default: null },
        { column_name: 'resultAway', is_nullable: 'YES', column_default: null },
        { column_name: 'resultHome', is_nullable: 'YES', column_default: null },
      ]);
    });

    it('existen los CHECK y la PK compuesta (un reporte por partido y equipo)', async () => {
      const constraints = await prisma.$queryRaw<{ conname: string; contype: string }[]>`
        SELECT conname, contype::text AS contype FROM pg_constraint
        WHERE conname IN ('matches_closure_check', 'match_result_reports_shape_check', 'match_result_reports_pkey',
          'match_result_reports_matchId_teamId_fkey', 'match_result_reports_reportedById_fkey')
        ORDER BY conname`;
      expect(constraints).toEqual([
        { conname: 'match_result_reports_matchId_teamId_fkey', contype: 'f' },
        { conname: 'match_result_reports_pkey', contype: 'p' },
        { conname: 'match_result_reports_reportedById_fkey', contype: 'f' },
        { conname: 'match_result_reports_shape_check', contype: 'c' },
        { conname: 'matches_closure_check', contype: 'c' },
      ]);
    });

    it('matches_closure_check: rechaza cierres incoherentes y cancelar un cerrado (23514)', async () => {
      const matchId = await finishedMatch();
      const bad = [
        `"closureStatus" = 'jugado', "closedAt" = now()`, // jugado sin marcador
        `"closureStatus" = 'jugado', "closedAt" = now(), "resultHome" = 1`, // falta away
        `"closureStatus" = 'jugado', "closedAt" = now(), "resultHome" = 100, "resultAway" = 0`,
        `"closureStatus" = 'jugado', "closedAt" = now(), "resultHome" = -1, "resultAway" = 0`,
        `"closureStatus" = 'jugado', "resultHome" = 1, "resultAway" = 0`, // sin closedAt
        `"closureStatus" = 'no_jugado', "closedAt" = now(), "resultHome" = 1, "resultAway" = 0`,
        `"closureStatus" = 'otro', "closedAt" = now()`,
        `"resultHome" = 1, "resultAway" = 0`, // marcador sin cierre
        `"closedAt" = now()`,
      ];
      for (const set of bad) {
        expect(
          await sqlState(() => prisma.$executeRawUnsafe(`UPDATE "matches" SET ${set} WHERE "id" = '${matchId}'`)),
        ).toBe('23514');
      }
      // Un propuesto no se puede cerrar.
      const proposed = await finishedMatch('propuesto');
      expect(
        await sqlState(() =>
          prisma.$executeRawUnsafe(
            `UPDATE "matches" SET "closureStatus" = 'no_jugado', "closedAt" = now() WHERE "id" = '${proposed}'`,
          ),
        ),
      ).toBe('23514');
      // Cierre válido; y después la BASE impide cancelarlo por cualquier camino.
      await prisma.$executeRawUnsafe(
        `UPDATE "matches" SET "closureStatus" = 'jugado', "closedAt" = now(), "resultHome" = 0, "resultAway" = 99 WHERE "id" = '${matchId}'`,
      );
      expect(
        await sqlState(() => prisma.$executeRawUnsafe(`UPDATE "matches" SET "status" = 'cancelado' WHERE "id" = '${matchId}'`)),
      ).toBe('23514');
      expect((await closureRow(matchId))?.status).toBe('confirmado');
    });

    it('match_result_reports: forma del reporte, equipo del partido y unicidad', async () => {
      const matchId = await finishedMatch();
      const insert = (teamId: string, values: string): Promise<unknown> =>
        prisma.$executeRawUnsafe(
          `INSERT INTO "match_result_reports" ("matchId", "teamId", "notPlayed", "home", "away", "updatedAt") VALUES ('${matchId}', '${teamId}', ${values}, now())`,
        );
      for (const values of ['false, NULL, NULL', 'false, 1, NULL', 'false, 100, 0', 'false, 0, -1', 'true, 1, 0', 'true, NULL, 0']) {
        expect(await sqlState(() => insert(world.proposerTeamId, values))).toBe('23514');
      }
      // Un equipo que NO juega el partido no puede tener reporte (FK compuesta a match_teams).
      const other = await prisma.team.create({ data: { name: 'Ajeno', sport: 'futbol' } });
      expect(await sqlState(() => insert(other.id, 'false, 1, 0'))).toBe('23503');
      await insert(world.proposerTeamId, 'false, 1, 0');
      expect(await sqlState(() => insert(world.proposerTeamId, 'false, 2, 0'))).toBe('23505');
      await prisma.matchResultReport.deleteMany({ where: { matchId } });
    });
  });

  describe('PUT /api/matches/:id/result', () => {
    it('403 jugador · 404 ajeno · 409 no confirmado / no terminado · 400 body: nunca escriben', async () => {
      const matchId = await finishedMatch();
      const proposed = await finishedMatch('propuesto');
      const cancelled = await finishedMatch('cancelado');
      const future = await insertMatch(world, { status: 'confirmado' });

      expect((await put(world.rivalPlayer, matchId, { home: 1, away: 0 })).status).toBe(403);
      expect((await put(proposerPlayer, matchId, { home: 1, away: 0 })).status).toBe(403);
      expect((await put(world.outsider, matchId, { home: 1, away: 0 })).status).toBe(404);
      expect((await put(world.proposer, matchId, { home: 1 })).status).toBe(400);
      expect((await put(world.proposer, matchId, { home: 1, away: 0, notPlayed: true })).status).toBe(400);

      for (const [id, code] of [
        [proposed, 'MATCH_NOT_CONFIRMED'],
        [cancelled, 'MATCH_NOT_CONFIRMED'],
        [future, 'MATCH_NOT_FINISHED'],
      ]) {
        const res = await put(world.proposer, id, { home: 1, away: 0 });
        expect(res.status).toBe(409);
        expect(res.body.errors[0].code).toBe(code);
      }
      expect(await prisma.matchResultReport.count()).toBe(0);
    });

    it('coincidencia → PLAYED: reporte + cierre en la base; status sigue confirmado; después 409 MATCH_ALREADY_CLOSED', async () => {
      const matchId = await finishedMatch();
      const first = await put(world.proposer, matchId, { home: 3, away: 2 });
      expect(first.status).toBe(200);
      expect(first.body.data.closure).toEqual({
        status: 'WAITING_RIVAL',
        myReport: { home: 3, away: 2, notPlayed: false },
        rivalReport: null,
        result: null,
      });
      expect((await detail(world.rivalCaptain, matchId)).body.data.closure.status).toBe('WAITING_ME');

      const second = await put(world.rivalCaptain, matchId, { home: 3, away: 2 });
      expect(second.status).toBe(200);
      expect(second.body.data.closure).toEqual({
        status: 'PLAYED',
        myReport: { home: 3, away: 2, notPlayed: false },
        rivalReport: { home: 3, away: 2, notPlayed: false },
        result: { home: 3, away: 2 },
      });
      const row = await closureRow(matchId);
      expect(row).toMatchObject({ status: 'confirmado', closureStatus: 'jugado', resultHome: 3, resultAway: 2 });
      expect(row?.closedAt).toBeInstanceOf(Date);
      expect(await reportsOf(matchId)).toHaveLength(2);

      for (const [user, body] of [
        [world.proposer, { home: 3, away: 2 }],
        [world.rivalCaptain, { home: 0, away: 0 }],
        [world.rivalCaptain, { notPlayed: true }],
      ] as const) {
        const res = await put(user, matchId, body);
        expect(res.status).toBe(409);
        expect(res.body.errors[0].code).toBe('MATCH_ALREADY_CLOSED');
      }
      expect(await closureRow(matchId)).toEqual(row);
      const reports = await reportsOf(matchId);
      expect(reports.map((r) => [r.home, r.away, r.notPlayed])).toEqual([
        [3, 2, false],
        [3, 2, false],
      ]);

      const closedDetail = await detail(world.proposer, matchId);
      expect(closedDetail.body.data.status).toBe('confirmado');
      expect(closedDetail.body.data.closure.status).toBe('PLAYED');
      expect(closedDetail.body.data.viewer.canCancel).toBe(false);
    });

    it('disputa → no cierra; corrección → al coincidir se confirma', async () => {
      const matchId = await finishedMatch();
      await put(world.proposer, matchId, { home: 2, away: 0 });
      const disputed = await put(world.rivalCaptain, matchId, { home: 1, away: 1 });
      expect(disputed.body.data.closure).toEqual({
        status: 'DISPUTED',
        myReport: { home: 1, away: 1, notPlayed: false },
        rivalReport: { home: 2, away: 0, notPlayed: false },
        result: null,
      });
      expect(await closureRow(matchId)).toMatchObject({ closureStatus: null, resultHome: null, closedAt: null });

      // Un jugador no ve reportes ni la disputa.
      expect((await detail(world.rivalPlayer, matchId)).body.data.closure).toEqual({
        status: 'PENDING',
        myReport: null,
        rivalReport: null,
        result: null,
      });

      const corrected = await put(world.rivalCaptain, matchId, { home: 2, away: 0 });
      expect(corrected.body.data.closure).toMatchObject({ status: 'PLAYED', result: { home: 2, away: 0 } });
      expect(await closureRow(matchId)).toMatchObject({ closureStatus: 'jugado', resultHome: 2, resultAway: 0 });
      expect((await detail(world.rivalPlayer, matchId)).body.data.closure).toEqual({
        status: 'PLAYED',
        myReport: null,
        rivalReport: null,
        result: { home: 2, away: 0 },
      });
    });

    it('ambos notPlayed → NOT_PLAYED; uno notPlayed y otro marcador → DISPUTED', async () => {
      const notPlayedId = await finishedMatch();
      await put(world.proposer, notPlayedId, { notPlayed: true });
      const closed = await put(world.rivalCaptain, notPlayedId, { notPlayed: true });
      expect(closed.body.data.closure).toEqual({
        status: 'NOT_PLAYED',
        myReport: { notPlayed: true },
        rivalReport: { notPlayed: true },
        result: null,
      });
      expect(await closureRow(notPlayedId)).toMatchObject({ closureStatus: 'no_jugado', resultHome: null, resultAway: null });

      const mixedId = await finishedMatch();
      await put(world.proposer, mixedId, { notPlayed: true });
      const mixed = await put(world.rivalCaptain, mixedId, { home: 0, away: 0 });
      expect(mixed.body.data.closure.status).toBe('DISPUTED');
      expect((await closureRow(mixedId))?.closureStatus).toBeNull();
      // Corregir de marcador a notPlayed deja el reporte sin marcador (CHECK de forma).
      const fixed = await put(world.rivalCaptain, mixedId, { notPlayed: true });
      expect(fixed.body.data.closure.status).toBe('NOT_PLAYED');
    });

    it('capitán destituido no reporta (403); el capitán nuevo sí; anti autoconfirmación (403 SAME_REPORTER)', async () => {
      const captain = await createUser('c1@int.fenix.test');
      const successor = await createUser('c2@int.fenix.test');
      const team = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
      await prisma.teamMember.createMany({
        data: [
          { teamId: team.id, userId: captain.id, role: 'capitan' },
          { teamId: team.id, userId: successor.id, role: 'jugador' },
        ],
      });
      const matchId = await insertMatch(world, { status: 'confirmado', startAt: nextPastSlot(), rivalTeamId: team.id });
      expect((await put(captain, matchId, { home: 4, away: 4 })).status).toBe(200);

      // Traspaso de capitanía en C: capitán → jugador, sucesor → capitán.
      await prisma.teamMember.updateMany({ where: { teamId: team.id, userId: captain.id }, data: { role: 'jugador' } });
      await prisma.teamMember.updateMany({ where: { teamId: team.id, userId: successor.id }, data: { role: 'capitan' } });
      expect((await put(captain, matchId, { home: 0, away: 0 })).status).toBe(403);

      // El ex capitán de C pasa a capitanear A (el otro equipo): no puede firmar también por A.
      await prisma.teamMember.updateMany({
        where: { teamId: world.proposerTeamId, userId: world.proposer.id },
        data: { role: 'jugador' },
      });
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: captain.id, role: 'capitan' } });
      const self = await put(captain, matchId, { home: 4, away: 4 });
      expect(self.status).toBe(403);
      expect(self.body.errors[0].code).toBe('SAME_REPORTER');
      expect((await closureRow(matchId))?.closureStatus).toBeNull();
      expect(await reportsOf(matchId)).toHaveLength(1);

      // Cuando el capitán nuevo de C vuelve a firmar el reporte de C, ya son dos personas: se cierra.
      expect((await put(successor, matchId, { home: 4, away: 4 })).status).toBe(200);
      const closed = await put(captain, matchId, { home: 4, away: 4 });
      expect(closed.body.data.closure.status).toBe('PLAYED');

      // Restaura el mundo para el resto de la suite.
      await prisma.teamMember.deleteMany({ where: { teamId: world.proposerTeamId, userId: captain.id } });
      await prisma.teamMember.updateMany({
        where: { teamId: world.proposerTeamId, userId: world.proposer.id },
        data: { role: 'capitan' },
      });
    });

    it('un equipo archivado no impide cerrar un partido ya jugado', async () => {
      const captain = await createUser('d1@int.fenix.test');
      const team = await prisma.team.create({ data: { name: 'D', sport: 'futbol', archived: true } });
      await prisma.teamMember.create({ data: { teamId: team.id, userId: captain.id, role: 'capitan' } });
      const matchId = await insertMatch(world, { status: 'confirmado', startAt: nextPastSlot(), rivalTeamId: team.id });
      await put(world.proposer, matchId, { home: 1, away: 0 });
      const res = await put(captain, matchId, { home: 1, away: 0 });
      expect(res.status).toBe(200);
      expect(res.body.data.closure.status).toBe('PLAYED');
    });

    it('si otra transacción retiene la fila del partido más que lock_timeout → 503 con Retry-After y sin escribir', async () => {
      const matchId = await finishedMatch();
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let unlock!: () => void;
      const released = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "matches" WHERE "id" = ${matchId} FOR UPDATE`;
          locked();
          await released;
        },
        { timeout: 20_000 },
      );
      await lockTaken;
      try {
        const res = await put(world.proposer, matchId, { home: 1, away: 0 });
        expect(res.status).toBe(503);
        expect(res.body.message).toBe(SERVICE_BUSY_MESSAGE);
        expect(res.headers['retry-after']).toBeDefined();
      } finally {
        unlock();
        await holder;
      }
      expect(await reportsOf(matchId)).toHaveLength(0);
      // Liberado el lock, el mismo reporte entra.
      expect((await put(world.proposer, matchId, { home: 1, away: 0 })).status).toBe(200);
    });
  });

  describe('carreras de reportes simultáneos', () => {
    it(`mismo marcador a la vez (${RACE_ITERATIONS} iteraciones) → un solo cierre; el primero ve WAITING_RIVAL y el segundo PLAYED`, async () => {
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        const matchId = await finishedMatch();
        const score = { home: i % 5, away: (i * 3) % 4 };
        const [a, b] = await Promise.all([put(world.proposer, matchId, score), put(world.rivalCaptain, matchId, score)]);
        expect([a.status, b.status]).toEqual([200, 200]);
        const statuses = [a.body.data.closure.status, b.body.data.closure.status].sort();
        // Serial: el que entra primero queda esperando; el segundo ve el reporte del otro y cierra.
        // Nunca dos WAITING_RIVAL (reportes iguales sin cerrar) ni dos cierres.
        expect(statuses).toEqual(['PLAYED', 'WAITING_RIVAL']);
        const row = await closureRow(matchId);
        expect(row).toMatchObject({ status: 'confirmado', closureStatus: 'jugado', resultHome: score.home, resultAway: score.away });
        expect(await reportsOf(matchId)).toHaveLength(2);
        const played = [a, b].find((r) => r.body.data.closure.status === 'PLAYED');
        expect((played?.body.data.closure as ClosureBody).result).toEqual(score);
      }
    });

    it(`"no se jugó" a la vez (${RACE_ITERATIONS} iteraciones) → NOT_PLAYED una sola vez`, async () => {
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        const matchId = await finishedMatch();
        const [a, b] = await Promise.all([
          put(world.proposer, matchId, { notPlayed: true }),
          put(world.rivalCaptain, matchId, { notPlayed: true }),
        ]);
        expect([a.status, b.status]).toEqual([200, 200]);
        expect([a.body.data.closure.status, b.body.data.closure.status].sort()).toEqual(['NOT_PLAYED', 'WAITING_RIVAL']);
        expect(await closureRow(matchId)).toMatchObject({ closureStatus: 'no_jugado', resultHome: null, resultAway: null });
      }
    });

    it(`marcadores distintos a la vez (${RACE_ITERATIONS} iteraciones) → disputa, nunca cierre`, async () => {
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        const matchId = await finishedMatch();
        const [a, b] = await Promise.all([
          put(world.proposer, matchId, { home: 2, away: 1 }),
          put(world.rivalCaptain, matchId, { home: 1, away: 2 }),
        ]);
        expect([a.status, b.status]).toEqual([200, 200]);
        expect([a.body.data.closure.status, b.body.data.closure.status].sort()).toEqual(['DISPUTED', 'WAITING_RIVAL']);
        expect(await closureRow(matchId)).toMatchObject({ closureStatus: null, resultHome: null, resultAway: null, closedAt: null });
        expect(await reportsOf(matchId)).toHaveLength(2);
      }
    });

    it(`tres escrituras a la vez: A reporta, B reporta y A corrige (${RACE_ITERATIONS} iteraciones) → siempre un estado serial`, async () => {
      const outcomes = { closed: 0, disputed: 0 };
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        const matchId = await finishedMatch();
        const responses = await Promise.all([
          put(world.proposer, matchId, { home: 1, away: 0 }),
          put(world.rivalCaptain, matchId, { home: 1, away: 0 }),
          put(world.proposer, matchId, { home: 2, away: 0 }),
        ]);
        // Cada respuesta es 200, o 409 MATCH_ALREADY_CLOSED si llegó después del cierre. Nunca 500 ni 503.
        for (const res of responses) {
          expect([200, 409]).toContain(res.status);
          if (res.status === 409) {
            expect(res.body.errors[0].code).toBe('MATCH_ALREADY_CLOSED');
          }
        }
        const row = await closureRow(matchId);
        const reports = await reportsOf(matchId);
        expect(reports).toHaveLength(2);
        const scores = reports.map((r) => `${r.home}-${r.away}`);
        if (row?.closureStatus === 'jugado') {
          // Cerrado ⇒ el marcador confirmado ES el de los dos reportes guardados (congelados).
          expect(scores).toEqual(['1-0', '1-0']);
          expect(row).toMatchObject({ resultHome: 1, resultAway: 0 });
          expect(responses.filter((r) => r.status === 200 && r.body.data.closure.status === 'PLAYED')).toHaveLength(1);
          outcomes.closed += 1;
        } else {
          // Sin cerrar ⇒ los reportes guardados difieren (la corrección de A entró antes que el cierre).
          expect(row).toMatchObject({ closureStatus: null, resultHome: null, closedAt: null });
          expect(scores.sort()).toEqual(['1-0', '2-0']);
          expect(responses.every((r) => r.status === 200)).toBe(true);
          outcomes.disputed += 1;
        }
      }
      expect(outcomes.closed + outcomes.disputed).toBe(RACE_ITERATIONS);
      console.info(`[SCRUM-197] carrera triple → cerrados: ${outcomes.closed} · en disputa: ${outcomes.disputed}`);
    });

    it(`reporte vs destitución del capitán a la vez (${RACE_ITERATIONS} iteraciones) → 200 con reporte o 403 sin reporte`, async () => {
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        const matchId = await finishedMatch();
        const [res] = await Promise.all([
          put(world.rivalCaptain, matchId, { home: 1, away: 1 }),
          prisma.teamMember.updateMany({
            where: { teamId: world.rivalTeamId, userId: world.rivalCaptain.id },
            data: { role: 'jugador' },
          }),
        ]);
        const reports = await reportsOf(matchId);
        expect([200, 403]).toContain(res.status);
        expect(reports).toHaveLength(res.status === 200 ? 1 : 0);
        await prisma.teamMember.updateMany({
          where: { teamId: world.rivalTeamId, userId: world.rivalCaptain.id },
          data: { role: 'capitan' },
        });
      }
    });
  });

  describe('un partido cerrado no se cancela (AC-8)', () => {
    it('DELETE de cualquiera de los dos capitanes → 409 MATCH_ALREADY_CLOSED; archivar un equipo no lo toca', async () => {
      const matchId = await finishedMatch();
      await put(world.proposer, matchId, { home: 1, away: 0 });
      await put(world.rivalCaptain, matchId, { home: 1, away: 0 });
      const before = await closureRow(matchId);
      for (const user of [world.proposer, world.rivalCaptain]) {
        const res = await request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearerFor(user));
        expect(res.status).toBe(409);
        expect(res.body.errors[0].code).toBe('MATCH_ALREADY_CLOSED');
      }
      expect((await request(app).patch(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.proposer)).send({})).status).toBe(404);
      expect(await closureRow(matchId)).toEqual(before);
    });
  });

  describe('GET /api/matches?pendingResult=true (AC-7)', () => {
    it('lista solo los terminados sin cerrar donde soy capitán (SQL real)', async () => {
      const captainE = await createUser('e1@int.fenix.test');
      const captainF = await createUser('f1@int.fenix.test');
      const playerF = await createUser('f2@int.fenix.test');
      const teamE = await prisma.team.create({ data: { name: 'E', sport: 'futbol' } });
      const teamF = await prisma.team.create({ data: { name: 'F', sport: 'futbol' } });
      await prisma.teamMember.createMany({
        data: [
          { teamId: teamE.id, userId: captainE.id, role: 'capitan' },
          { teamId: teamF.id, userId: captainF.id, role: 'capitan' },
          { teamId: teamF.id, userId: playerF.id, role: 'jugador' },
        ],
      });
      const mini: IntWorld = { ...world, proposer: captainE, proposerTeamId: teamE.id, rivalTeamId: teamF.id };
      const pending = await insertMatch(mini, { status: 'confirmado', startAt: nextPastSlot() });
      const waiting = await insertMatch(mini, { status: 'confirmado', startAt: nextPastSlot() });
      const closed = await insertMatch(mini, { status: 'confirmado', startAt: nextPastSlot() });
      await insertMatch(mini, { status: 'cancelado', startAt: nextPastSlot() });
      await insertMatch(mini, { status: 'confirmado' }); // futuro
      await insertMatch(mini, { status: 'confirmado', startAt: nextPastSlot(), legacy: true });
      await put(captainE, waiting, { home: 1, away: 0 });
      await put(captainE, closed, { home: 1, away: 0 });
      await put(captainF, closed, { home: 1, away: 0 });

      const list = (user: IntUser, query: string): request.Test =>
        request(app).get(`/api/matches?${query}`).set('Authorization', bearerFor(user));
      for (const captain of [captainE, captainF]) {
        const res = await list(captain, 'pendingResult=true');
        expect(res.status).toBe(200);
        expect(res.body.data.total).toBe(2);
        expect(res.body.data.matches.map((m: { id: string }) => m.id)).toEqual([pending, waiting]);
      }
      expect((await list(playerF, 'pendingResult=true')).body.data.total).toBe(0);
      expect((await list(world.outsider, 'pendingResult=true')).body.data.total).toBe(0);
      expect((await list(captainF, 'pendingResult=true&scope=sent')).body.data.total).toBe(0);
      expect((await list(captainF, 'pendingResult=true&scope=received&limit=1')).body.data).toMatchObject({
        total: 2,
        limit: 1,
      });
      expect((await list(playerF, 'pendingResult=false')).body.data.total).toBe(6);
      expect((await list(captainE, 'pendingResult=si')).status).toBe(400);
    });
  });

  describe('GET /api/matches/head-to-head (AC-6)', () => {
    let captainG: IntUser;
    let captainH: IntUser;
    let teamG: string;
    let teamH: string;
    let teamI: string;

    beforeAll(async () => {
      captainG = await createUser('g1@int.fenix.test');
      captainH = await createUser('h1@int.fenix.test');
      const [g, h, i] = await Promise.all(
        ['G', 'H', 'I'].map((name) => prisma.team.create({ data: { name, sport: 'futbol' } })),
      );
      teamG = g.id;
      teamH = h.id;
      teamI = i.id;
      await prisma.teamMember.createMany({
        data: [
          { teamId: teamG, userId: captainG.id, role: 'capitan' },
          { teamId: teamH, userId: captainH.id, role: 'capitan' },
        ],
      });
    });

    function h2h(user: IntUser, a: string, b: string): request.Test {
      return request(app).get(`/api/matches/head-to-head?teamA=${a}&teamB=${b}`).set('Authorization', bearerFor(user));
    }

    /** Partido terminado `proponent` (home) vs `rival` (away), cerrado por la API con ese marcador. */
    async function played(proponent: 'G' | 'H', home: number, away: number): Promise<string> {
      const mini: IntWorld = {
        ...world,
        proposer: proponent === 'G' ? captainG : captainH,
        proposerTeamId: proponent === 'G' ? teamG : teamH,
        rivalTeamId: proponent === 'G' ? teamH : teamG,
      };
      const matchId = await insertMatch(mini, { status: 'confirmado', startAt: nextPastSlot() });
      await put(captainG, matchId, { home, away });
      const res = await put(captainH, matchId, { home, away });
      expect(res.body.data.closure.status).toBe('PLAYED');
      return matchId;
    }

    it('sin partidos → todo en 0', async () => {
      const res = await h2h(captainG, teamG, teamH);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { teamAWins: 0, teamBWins: 0, draws: 0, played: 0 } });
    });

    it('cuenta solo los JUGADOS, con el lado de cada equipo en cada partido; simétrico al invertir teamA/teamB', async () => {
      await played('G', 3, 1); // G local gana
      await played('G', 0, 2); // G local pierde → gana H
      await played('H', 1, 4); // H local pierde → gana G (de visita)
      await played('H', 2, 0); // H local gana
      await played('H', 5, 5); // empate
      await played('G', 0, 0); // empate
      await played('G', 1, 0); // G gana
      // No cuentan: no jugado, en disputa, esperando un reporte, cancelado y contra otro equipo.
      const base: IntWorld = { ...world, proposer: captainG, proposerTeamId: teamG, rivalTeamId: teamH };
      const notPlayed = await insertMatch(base, { status: 'confirmado', startAt: nextPastSlot() });
      await put(captainG, notPlayed, { notPlayed: true });
      await put(captainH, notPlayed, { notPlayed: true });
      const disputed = await insertMatch(base, { status: 'confirmado', startAt: nextPastSlot() });
      await put(captainG, disputed, { home: 9, away: 0 });
      await put(captainH, disputed, { home: 0, away: 9 });
      const waiting = await insertMatch(base, { status: 'confirmado', startAt: nextPastSlot() });
      await put(captainG, waiting, { home: 9, away: 0 });
      await insertMatch(base, { status: 'cancelado', startAt: nextPastSlot() });
      const vsOther = await insertMatch({ ...base, rivalTeamId: teamI }, { status: 'confirmado', startAt: nextPastSlot() });
      await prisma.match.update({
        where: { id: vsOther },
        data: { closureStatus: 'jugado', resultHome: 7, resultAway: 0, closedAt: new Date() },
      });

      const gh = await h2h(captainG, teamG, teamH);
      expect(gh.body.data).toEqual({ teamAWins: 3, teamBWins: 2, draws: 2, played: 7 });
      const hg = await h2h(captainH, teamH, teamG);
      expect(hg.body.data).toEqual({ teamAWins: 2, teamBWins: 3, draws: 2, played: 7 });
      expect((await h2h(captainG, teamG, teamI)).body.data).toEqual({ teamAWins: 1, teamBWins: 0, draws: 0, played: 1 });
      expect((await h2h(captainH, teamH, teamI)).body.data).toEqual({ teamAWins: 0, teamBWins: 0, draws: 0, played: 0 });
    });

    it('403 para quien no es miembro de ninguno de los dos; 400 con query inválida', async () => {
      expect((await h2h(world.outsider, teamG, teamH)).status).toBe(403);
      expect((await h2h(captainG, teamH, teamI)).status).toBe(403);
      expect((await h2h(captainG, 'no-existe-1', 'no-existe-2')).status).toBe(403);
      expect((await h2h(captainG, teamG, teamG)).status).toBe(400);
      const noAuth = await request(app).get(`/api/matches/head-to-head?teamA=${teamG}&teamB=${teamH}`);
      expect(noAuth.status).toBe(401);
    });

    it('consulta indexada: con volumen el plan no hace Seq Scan sobre matches ni match_teams', async () => {
      // 60 equipos y 6 000 partidos jugados (cada uno en su bloque, en otra cancha), repartidos entre pares.
      const venue = await prisma.venue.create({
        data: { name: 'Volumen', sports: ['futbol'], address: 'x', city: 'x', ownerId: world.outsider.id },
      });
      await prisma.$executeRawUnsafe(
        `INSERT INTO "Team" ("id", "name", "sport", "updatedAt") SELECT 'vol-team-' || g, 'Vol ' || g, 'futbol', now() FROM generate_series(0, 59) g`,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "matches" ("id", "sport", "venueId", "startAt", "endAt", "status", "ownerId", "updatedAt", "closureStatus", "resultHome", "resultAway", "closedAt")
         SELECT 'vol-match-' || g, 'futbol', '${venue.id}',
                timestamp '2010-01-01 12:00:00' + g * interval '2 hours',
                timestamp '2010-01-01 13:00:00' + g * interval '2 hours',
                'confirmado', '${world.outsider.id}', now(), 'jugado', g % 4, (g / 4) % 4, now()
         FROM generate_series(0, 5999) g`,
      );
      await prisma.$executeRawUnsafe(
        `INSERT INTO "match_teams" ("matchId", "teamId", "side")
         SELECT 'vol-match-' || g, 'vol-team-' || (g % 60), 'proponente' FROM generate_series(0, 5999) g
         UNION ALL
         SELECT 'vol-match-' || g, 'vol-team-' || ((g % 60 + 1 + (g / 60) % 59) % 60), 'rival' FROM generate_series(0, 5999) g`,
      );
      await prisma.$executeRawUnsafe('ANALYZE "matches"');
      await prisma.$executeRawUnsafe('ANALYZE "match_teams"');

      const query = headToHeadSql('vol-team-0', 'vol-team-1');
      const plan = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN ${query.text}`, ...query.values);
      const text = plan.map((row) => row['QUERY PLAN']).join('\n');
      expect(text).not.toMatch(/Seq Scan/);
      expect(text).toMatch(/match_teams_pkey|match_teams_teamId_idx|match_teams_teamId_side_idx/);
      expect(text).toMatch(/matches_pkey/);

      // Y el resultado coincide con el conteo hecho a mano sobre los mismos datos.
      const [expected] = await prisma.$queryRawUnsafe<{ played: number }[]>(
        `SELECT COUNT(*)::int AS played FROM "match_teams" a JOIN "match_teams" b ON b."matchId" = a."matchId"
         WHERE a."teamId" = 'vol-team-0' AND b."teamId" = 'vol-team-1'`,
      );
      const [row] = await prisma.$queryRaw<{ teamAWins: number; teamBWins: number; draws: number; played: number }[]>(query);
      expect(expected.played).toBeGreaterThan(0);
      expect(row.played).toBe(expected.played);
      expect(row.teamAWins + row.teamBWins + row.draws).toBe(row.played);
    });
  });
});
