import request from 'supertest';
import {
  bearer,
  createTestApp,
  freezeMatchesClock,
  seedLegacyMatch,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import {
  __rawLockLog,
  __resetMockPrisma,
  __seedResultReport,
  __seedTeam,
  __seedTeamMember,
  __storedMatchById,
  __storedMatches,
  __storedResultReports,
  __storedTeamById,
  __storedTeamMembers,
  __transactionOptions,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';
import { TX_OPTIONS } from '../../../src/config/transactions';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-197 (cierre del partido, match-path + security): PUT /matches/:id/result,
 * `closure` en GET /matches/:id, head-to-head, pendingResult y "un cerrado no se
 * cancela". Unit con el mock de Prisma (sin rollback ni concurrencia reales): la
 * atomicidad, la carrera de dos reportes y los CHECK de la base se prueban en
 * tests/integration/matches.closure.int.test.ts.
 */
const NOW = new Date('2029-10-20T12:00:00.000Z');
const HOUR = 3600_000;

describe('Cierre del partido (SCRUM-197)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    freezeMatchesClock(NOW);
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Partido confirmado que terminó hace `hoursAgo` horas (duración 1 h). */
  function finished(hoursAgo = 2, status = 'confirmado'): string {
    return seedSidedMatch(scenario, actors.proposer.id, {
      status,
      startAt: new Date(NOW.getTime() - (hoursAgo + 1) * HOUR),
    }).id;
  }

  function put(user: TestUser, matchId: string, body: unknown): request.Test {
    return request(app).put(`/api/matches/${matchId}/result`).set('Authorization', bearer(user)).send(body as object);
  }

  function detail(user: TestUser, matchId: string): request.Test {
    return request(app).get(`/api/matches/${matchId}`).set('Authorization', bearer(user));
  }

  function setRole(teamId: string, userId: string, role: string): void {
    const member = __storedTeamMembers().find((m) => m.teamId === teamId && m.userId === userId);
    if (!member) throw new Error('membresía no sembrada');
    member.role = role;
  }

  function storedRow(matchId: string): ReturnType<typeof __storedMatches>[number] {
    const row = __storedMatches().find((m) => m.id === matchId);
    if (!row) throw new Error('partido no sembrado');
    return row;
  }

  describe('PUT /api/matches/:matchId/result — autenticación, autorización y validación', () => {
    it('sin token → 401', async () => {
      const res = await request(app).put(`/api/matches/${finished()}/result`).send({ home: 1, away: 0 });
      expect(res.status).toBe(401);
    });

    it('id inválido → 400', async () => {
      const res = await put(actors.proposer, 'id inválido!', { home: 1, away: 0 });
      expect(res.status).toBe(400);
    });

    it('ajeno al partido → 404 (no revela que existe); partido inexistente → 404', async () => {
      expect((await put(actors.outsider, finished(), { home: 1, away: 0 })).status).toBe(404);
      expect((await put(actors.proposer, 'no-existe', { home: 1, away: 0 })).status).toBe(404);
      expect(__storedResultReports()).toHaveLength(0);
    });

    it.each([['proposerPlayer'], ['rivalPlayer']] as const)('%s (jugador, no capitán) → 403 y no escribe', async (who) => {
      const res = await put(actors[who], finished(), { home: 1, away: 0 });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Solo los capitanes de los dos equipos pueden cargar el resultado',
      });
      expect(__storedResultReports()).toHaveLength(0);
    });

    it('el dueño del partido que ya NO es capitán → 403 (manda la capitanía actual, no haber propuesto)', async () => {
      const matchId = finished();
      setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
      setRole(scenario.proposerTeamId, actors.proposerPlayer.id, 'capitan');
      expect((await put(actors.proposer, matchId, { home: 1, away: 0 })).status).toBe(403);
      // El capitán nuevo sí reporta.
      expect((await put(actors.proposerPlayer, matchId, { home: 1, away: 0 })).status).toBe(200);
    });

    it('partido legado (sin lados) → 403: nadie es capitán de un lado', async () => {
      const legacy = seedLegacyMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() - 3 * HOUR),
      });
      expect((await put(actors.proposer, legacy.id, { home: 1, away: 0 })).status).toBe(403);
    });

    it.each([
      [{}],
      [{ home: 1 }],
      [{ home: '1', away: 0 }],
      [{ home: 1.5, away: 0 }],
      [{ home: -1, away: 0 }],
      [{ home: 100, away: 0 }],
      [{ notPlayed: true, home: 1, away: 0 }],
      [{ notPlayed: 'true' }],
      [{ home: 1, away: 0, teamId: 'otro' }],
      [[1, 0]],
    ])('body %j → 400 con errors[] y sin escribir', async (body) => {
      const res = await put(actors.proposer, finished(), body);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Resultado inválido');
      expect(res.body.errors.length).toBeGreaterThan(0);
      expect(__storedResultReports()).toHaveLength(0);
    });

    it('la validación del body va antes que la búsqueda del partido', async () => {
      const findUnique = jest.spyOn(mockPrisma.match, 'findUnique');
      expect((await put(actors.proposer, 'no-existe', { home: 'x' })).status).toBe(400);
      expect(findUnique).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/matches/:matchId/result — estado del partido (códigos del contrato)', () => {
    it.each([['propuesto'], ['rechazado'], ['cancelado']])('partido %s → 409 MATCH_NOT_CONFIRMED', async (status) => {
      const res = await put(actors.proposer, finished(2, status), { home: 1, away: 0 });
      expect(res.status).toBe(409);
      expect(res.body.errors).toEqual([
        { field: 'match', code: 'MATCH_NOT_CONFIRMED', message: 'Solo se carga el resultado de un partido confirmado' },
      ]);
      expect(__storedResultReports()).toHaveLength(0);
    });

    it('confirmado que aún no termina (ni empezado, ni en juego) → 409 MATCH_NOT_FINISHED', async () => {
      const future = seedSidedMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() + 24 * HOUR),
      }).id;
      const playing = seedSidedMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() - HOUR / 2),
      }).id;
      for (const matchId of [future, playing]) {
        const res = await put(actors.rivalCaptain, matchId, { home: 1, away: 0 });
        expect(res.status).toBe(409);
        expect(res.body.errors[0].code).toBe('MATCH_NOT_FINISHED');
      }
      expect(__storedResultReports()).toHaveLength(0);
    });

    it('límite exacto: endAt == now ya admite el reporte; 1 ms antes no', async () => {
      const matchId = seedSidedMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() - HOUR),
      }).id;
      expect((await put(actors.proposer, matchId, { home: 1, away: 0 })).status).toBe(200);
      jest.spyOn(clock, 'now').mockReturnValue(new Date(NOW.getTime() - 1));
      const early = await put(actors.rivalCaptain, matchId, { home: 1, away: 0 });
      expect(early.status).toBe(409);
      expect(early.body.errors[0].code).toBe('MATCH_NOT_FINISHED');
    });

    it('partido ya cerrado → 409 MATCH_ALREADY_CLOSED, ni con el mismo marcador ni con otro', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 2, away: 1 });
      await put(actors.rivalCaptain, matchId, { home: 2, away: 1 });
      const before = JSON.stringify([__storedMatchById(matchId), __storedResultReports()]);
      for (const [user, body] of [
        [actors.proposer, { home: 2, away: 1 }],
        [actors.rivalCaptain, { home: 5, away: 5 }],
        [actors.proposer, { notPlayed: true }],
      ] as const) {
        const res = await put(user, matchId, body);
        expect(res.status).toBe(409);
        expect(res.body.errors).toEqual([
          { field: 'match', code: 'MATCH_ALREADY_CLOSED', message: 'El partido ya está cerrado' },
        ]);
      }
      expect(JSON.stringify([__storedMatchById(matchId), __storedResultReports()])).toBe(before);
    });
  });

  describe('PUT /api/matches/:matchId/result — reportes, coincidencia y disputa', () => {
    it('primer reporte → 200 WAITING_RIVAL; el partido sigue confirmado y sin cerrar', async () => {
      const matchId = finished();
      const res = await put(actors.proposer, matchId, { home: 2, away: 1 });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'success',
        data: {
          closure: {
            status: 'WAITING_RIVAL',
            myReport: { home: 2, away: 1, notPlayed: false },
            rivalReport: null,
            result: null,
          },
        },
      });
      expect(__storedMatchById(matchId)).toMatchObject({ status: 'confirmado', closureStatus: null, closedAt: null });
      expect(__storedResultReports()).toEqual([
        expect.objectContaining({
          matchId,
          teamId: scenario.proposerTeamId,
          reportedById: actors.proposer.id,
          notPlayed: false,
          home: 2,
          away: 1,
        }),
      ]);
    });

    it('los dos coinciden → PLAYED con marcador confirmado; status sigue "confirmado"', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 2, away: 1 });
      const res = await put(actors.rivalCaptain, matchId, { home: 2, away: 1, notPlayed: false });
      expect(res.status).toBe(200);
      expect(res.body.data.closure).toEqual({
        status: 'PLAYED',
        myReport: { home: 2, away: 1, notPlayed: false },
        rivalReport: { home: 2, away: 1, notPlayed: false },
        result: { home: 2, away: 1 },
      });
      expect(__storedMatchById(matchId)).toMatchObject({
        status: 'confirmado',
        closureStatus: 'jugado',
        resultHome: 2,
        resultAway: 1,
        closedAt: NOW,
      });
    });

    it('home/away son del proponente/rival sin importar quién reporta: 2-1 y 1-2 NO coinciden', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 2, away: 1 });
      const res = await put(actors.rivalCaptain, matchId, { home: 1, away: 2 });
      expect(res.body.data.closure.status).toBe('DISPUTED');
      expect(__storedMatchById(matchId)?.closureStatus).toBeNull();
    });

    it('ambos "no se jugó" → NOT_PLAYED sin marcador', async () => {
      const matchId = finished();
      const first = await put(actors.rivalCaptain, matchId, { notPlayed: true });
      expect(first.body.data.closure).toEqual({
        status: 'WAITING_RIVAL',
        myReport: { notPlayed: true },
        rivalReport: null,
        result: null,
      });
      const res = await put(actors.proposer, matchId, { notPlayed: true });
      expect(res.body.data.closure).toEqual({
        status: 'NOT_PLAYED',
        myReport: { notPlayed: true },
        rivalReport: { notPlayed: true },
        result: null,
      });
      expect(__storedMatchById(matchId)).toMatchObject({
        closureStatus: 'no_jugado',
        resultHome: null,
        resultAway: null,
        closedAt: NOW,
      });
    });

    it('uno "no se jugó" y el otro marcador (aunque sea 0-0) → DISPUTED, sin cerrar', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { notPlayed: true });
      const res = await put(actors.rivalCaptain, matchId, { home: 0, away: 0 });
      expect(res.body.data.closure).toEqual({
        status: 'DISPUTED',
        myReport: { home: 0, away: 0, notPlayed: false },
        rivalReport: { notPlayed: true },
        result: null,
      });
      expect(__storedMatchById(matchId)?.closureStatus).toBeNull();
    });

    it('disputa → corrección → al coincidir se confirma (AC-4)', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 3, away: 1 });
      const disputed = await put(actors.rivalCaptain, matchId, { home: 3, away: 2 });
      expect(disputed.body.data.closure.status).toBe('DISPUTED');
      // El proponente corrige a otro marcador que tampoco coincide: sigue en disputa.
      const still = await put(actors.proposer, matchId, { home: 4, away: 2 });
      expect(still.body.data.closure).toMatchObject({
        status: 'DISPUTED',
        myReport: { home: 4, away: 2, notPlayed: false },
        rivalReport: { home: 3, away: 2, notPlayed: false },
      });
      expect(__storedResultReports()).toHaveLength(2);
      // Acepta el del rival.
      const closed = await put(actors.proposer, matchId, { home: 3, away: 2 });
      expect(closed.body.data.closure).toMatchObject({ status: 'PLAYED', result: { home: 3, away: 2 } });
      expect(__storedMatchById(matchId)).toMatchObject({ closureStatus: 'jugado', resultHome: 3, resultAway: 2 });
    });

    it('corregir de marcador a "no se jugó" limpia el marcador del reporte', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 3, away: 1 });
      await put(actors.proposer, matchId, { notPlayed: true });
      expect(__storedResultReports()).toEqual([
        expect.objectContaining({ notPlayed: true, home: null, away: null }),
      ]);
    });

    it('repetir el mismo reporte es idempotente (un solo reporte por equipo)', async () => {
      const matchId = finished();
      const a = await put(actors.proposer, matchId, { home: 1, away: 1 });
      const b = await put(actors.proposer, matchId, { home: 1, away: 1 });
      expect(b.status).toBe(200);
      expect(b.body).toEqual(a.body);
      expect(__storedResultReports()).toHaveLength(1);
    });

    it('un equipo archivado no impide cerrar un partido ya jugado', async () => {
      const matchId = finished();
      const team = __storedTeamById(scenario.rivalTeamId);
      if (!team) throw new Error('equipo no sembrado');
      team.archived = true;
      await put(actors.proposer, matchId, { home: 1, away: 0 });
      const res = await put(actors.rivalCaptain, matchId, { home: 1, away: 0 });
      expect(res.body.data.closure.status).toBe('PLAYED');
    });
  });

  describe('PUT /api/matches/:matchId/result — escritura bajo lock (match-path)', () => {
    it('una transacción con opciones explícitas, lock_timeout y locks en orden membresía → partido', async () => {
      const matchId = finished();
      const memberLock = jest.spyOn(mockPrisma.teamMember, 'updateMany');
      await put(actors.rivalCaptain, matchId, { home: 1, away: 0 });
      expect(__transactionOptions()).toEqual([TX_OPTIONS]);
      expect(memberLock).toHaveBeenCalledWith({
        where: { teamId: scenario.rivalTeamId, userId: actors.rivalCaptain.id, role: 'capitan' },
        data: { role: 'capitan' },
      });
      expect(__rawLockLog()).toEqual(['match:result']);
      // El lock de la membresía (UPDATE no-op) va ANTES que el del partido.
      const raw = jest.spyOn(mockPrisma, '$queryRaw');
      memberLock.mockClear();
      await put(actors.rivalCaptain, matchId, { home: 1, away: 0 });
      expect(memberLock.mock.invocationCallOrder[0]).toBeLessThan(raw.mock.invocationCallOrder[0]);
    });

    it('el cierre es un updateMany CONDICIONAL (confirmado, sin cerrar, endAt <= now)', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 2, away: 2 });
      const spy = jest.spyOn(mockPrisma.match, 'updateMany');
      await put(actors.rivalCaptain, matchId, { home: 2, away: 2 });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith({
        where: { id: matchId, status: 'confirmado', closureStatus: null, endAt: { lte: NOW } },
        data: { closureStatus: 'jugado', resultHome: 2, resultAway: 2, closedAt: NOW },
      });
    });

    it('sin coincidencia NO se toca la fila del partido', async () => {
      const matchId = finished();
      const spy = jest.spyOn(mockPrisma.match, 'updateMany');
      await put(actors.proposer, matchId, { home: 2, away: 2 });
      await put(actors.rivalCaptain, matchId, { home: 0, away: 2 });
      expect(spy).not.toHaveBeenCalled();
    });

    it('capitán destituido entre la lectura y el lock → 403 y no escribe', async () => {
      const matchId = finished();
      const original = mockPrisma.teamMember.updateMany.bind(mockPrisma.teamMember);
      jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async (args) => {
        // La destitución se confirma justo antes del lock de la membresía.
        setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
        return original(args);
      });
      const res = await put(actors.proposer, matchId, { home: 1, away: 0 });
      expect(res.status).toBe(403);
      expect(__storedResultReports()).toHaveLength(0);
    });

    it('el estado se re-chequea BAJO el lock: cerrado por otro entre la lectura y el lock → 409 sin escribir', async () => {
      const matchId = finished();
      const original = mockPrisma.$queryRaw.bind(mockPrisma);
      jest.spyOn(mockPrisma, '$queryRaw').mockImplementationOnce(async (query) => {
        Object.assign(storedRow(matchId), { closureStatus: 'jugado', resultHome: 9, resultAway: 9, closedAt: NOW });
        return original(query);
      });
      const res = await put(actors.proposer, matchId, { home: 1, away: 0 });
      expect(res.status).toBe(409);
      expect(res.body.errors[0].code).toBe('MATCH_ALREADY_CLOSED');
      expect(__storedResultReports()).toHaveLength(0);
      expect(__storedMatchById(matchId)).toMatchObject({ resultHome: 9, resultAway: 9 });
    });

    it('cancelado/borrado entre la lectura y el lock → 409 MATCH_NOT_CONFIRMED / 404', async () => {
      const matchId = finished();
      const original = mockPrisma.$queryRaw.bind(mockPrisma);
      jest.spyOn(mockPrisma, '$queryRaw').mockImplementationOnce(async (query) => {
        storedRow(matchId).status = 'cancelado';
        return original(query);
      });
      const cancelled = await put(actors.proposer, matchId, { home: 1, away: 0 });
      expect(cancelled.status).toBe(409);
      expect(cancelled.body.errors[0].code).toBe('MATCH_NOT_CONFIRMED');

      storedRow(matchId).status = 'confirmado';
      jest.spyOn(mockPrisma, '$queryRaw').mockResolvedValueOnce([] as never);
      expect((await put(actors.proposer, matchId, { home: 1, away: 0 })).status).toBe(404);
      expect(__storedResultReports()).toHaveLength(0);
    });

    it('el instante se toma DESPUÉS de los locks (una espera no adelanta el cierre)', async () => {
      const matchId = seedSidedMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() - HOUR),
      }).id;
      const original = mockPrisma.$queryRaw.bind(mockPrisma);
      jest.spyOn(mockPrisma, '$queryRaw').mockImplementationOnce(async (query) => {
        // Reloj no monótono durante la espera del lock: bajo lock el partido "aún no termina".
        jest.spyOn(clock, 'now').mockReturnValue(new Date(NOW.getTime() - 1));
        return original(query);
      });
      const res = await put(actors.proposer, matchId, { home: 1, away: 0 });
      expect(res.status).toBe(409);
      expect(res.body.errors[0].code).toBe('MATCH_NOT_FINISHED');
      expect(__storedResultReports()).toHaveLength(0);
    });

    it('si el UPDATE condicional del cierre no escribe exactamente 1 fila → 409 (fail-closed)', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 1, away: 0 });
      jest.spyOn(mockPrisma.match, 'updateMany').mockResolvedValueOnce({ count: 0 });
      const res = await put(actors.rivalCaptain, matchId, { home: 1, away: 0 });
      expect(res.status).toBe(409);
      expect(res.body.errors[0].code).toBe('MATCH_ALREADY_CLOSED');
      expect(__storedMatchById(matchId)?.closureStatus).toBeNull();
    });
  });

  describe('anti autoconfirmación: una persona no firma los dos reportes', () => {
    /** U (capitán de A, ya reportó por A) pasa a ser capitán de B. */
    function moveProposerToRivalCaptaincy(): void {
      setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
      setRole(scenario.proposerTeamId, actors.proposerPlayer.id, 'capitan');
      setRole(scenario.rivalTeamId, actors.rivalCaptain.id, 'jugador');
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposer.id, role: 'capitan' });
    }

    it('reportó por A y ahora capitanea B → 403 SAME_REPORTER; no cierra ni escribe', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 5, away: 0 });
      moveProposerToRivalCaptaincy();
      const res = await put(actors.proposer, matchId, { home: 5, away: 0 });
      expect(res.status).toBe(403);
      expect(res.body.errors[0].code).toBe('SAME_REPORTER');
      expect(__storedResultReports()).toHaveLength(1);
      expect(__storedMatchById(matchId)?.closureStatus).toBeNull();
      // Cuando el capitán nuevo de A firma el reporte de A, U ya puede reportar por B y se cierra.
      expect((await put(actors.proposerPlayer, matchId, { home: 5, away: 0 })).status).toBe(200);
      const closed = await put(actors.proposer, matchId, { home: 5, away: 0 });
      expect(closed.body.data.closure.status).toBe('PLAYED');
    });

    it('capitán de los DOS equipos: reporta solo por el rival y nunca cierra solo', async () => {
      const matchId = finished();
      // U sigue de capitán de A y además pasa a capitanear B.
      setRole(scenario.rivalTeamId, actors.rivalCaptain.id, 'jugador');
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposer.id, role: 'capitan' });
      const first = await put(actors.proposer, matchId, { home: 1, away: 0 });
      const second = await put(actors.proposer, matchId, { home: 1, away: 0 });
      expect(first.body.data.closure.status).toBe('WAITING_RIVAL');
      expect(second.body.data.closure.status).toBe('WAITING_RIVAL');
      expect(__storedResultReports()).toEqual([expect.objectContaining({ teamId: scenario.rivalTeamId })]);
      expect(__storedMatchById(matchId)?.closureStatus).toBeNull();
    });
  });

  describe('GET /api/matches/:matchId — closure relativo a quien consulta (AC-5)', () => {
    it('null si no está confirmado o aún no termina; y no se leen reportes', async () => {
      const findReports = jest.spyOn(mockPrisma.matchResultReport, 'findMany');
      const proposed = finished(2, 'propuesto');
      const cancelled = finished(4, 'cancelado');
      const future = seedSidedMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() + 24 * HOUR),
      }).id;
      for (const matchId of [proposed, cancelled, future]) {
        const res = await detail(actors.proposer, matchId);
        expect(res.status).toBe(200);
        expect(res.body.data.closure).toBeNull();
      }
      expect(findReports).not.toHaveBeenCalled();
    });

    it('legado confirmado y terminado → closure null', async () => {
      const legacy = seedLegacyMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() - 3 * HOUR),
      });
      expect((await detail(actors.proposer, legacy.id)).body.data.closure).toBeNull();
    });

    it('PENDING → WAITING_RIVAL / WAITING_ME → DISPUTED → PLAYED, desde cada capitán', async () => {
      const matchId = finished();
      const pending = { status: 'PENDING', myReport: null, rivalReport: null, result: null };
      expect((await detail(actors.proposer, matchId)).body.data.closure).toEqual(pending);
      expect((await detail(actors.rivalCaptain, matchId)).body.data.closure).toEqual(pending);

      await put(actors.proposer, matchId, { home: 2, away: 1 });
      expect((await detail(actors.proposer, matchId)).body.data.closure).toEqual({
        status: 'WAITING_RIVAL',
        myReport: { home: 2, away: 1, notPlayed: false },
        rivalReport: null,
        result: null,
      });
      expect((await detail(actors.rivalCaptain, matchId)).body.data.closure).toEqual({
        status: 'WAITING_ME',
        myReport: null,
        rivalReport: { home: 2, away: 1, notPlayed: false },
        result: null,
      });

      await put(actors.rivalCaptain, matchId, { home: 1, away: 1 });
      expect((await detail(actors.proposer, matchId)).body.data.closure).toEqual({
        status: 'DISPUTED',
        myReport: { home: 2, away: 1, notPlayed: false },
        rivalReport: { home: 1, away: 1, notPlayed: false },
        result: null,
      });

      await put(actors.proposer, matchId, { home: 1, away: 1 });
      const played = await detail(actors.rivalCaptain, matchId);
      expect(played.body.data.closure).toEqual({
        status: 'PLAYED',
        myReport: { home: 1, away: 1, notPlayed: false },
        rivalReport: { home: 1, away: 1, notPlayed: false },
        result: { home: 1, away: 1 },
      });
      // Compatibilidad: el enum de estados no cambia y un cerrado no se puede cancelar.
      expect(played.body.data.status).toBe('confirmado');
      expect(played.body.data.viewer.canCancel).toBe(false);
    });

    it('un jugador (no capitán) NUNCA ve reportes: PENDING aun en disputa; con cierre, solo el resultado', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 2, away: 1 });
      await put(actors.rivalCaptain, matchId, { home: 0, away: 0 });
      const findReports = jest.spyOn(mockPrisma.matchResultReport, 'findMany');
      for (const player of [actors.proposerPlayer, actors.rivalPlayer]) {
        expect((await detail(player, matchId)).body.data.closure).toEqual({
          status: 'PENDING',
          myReport: null,
          rivalReport: null,
          result: null,
        });
      }
      expect(findReports).not.toHaveBeenCalled();

      await put(actors.rivalCaptain, matchId, { home: 2, away: 1 });
      expect((await detail(actors.rivalPlayer, matchId)).body.data.closure).toEqual({
        status: 'PLAYED',
        myReport: null,
        rivalReport: null,
        result: { home: 2, away: 1 },
      });
      expect(findReports).not.toHaveBeenCalled();
    });

    it('un ajeno sigue recibiendo 404 (sin closure ni existencia)', async () => {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 2, away: 1 });
      expect((await detail(actors.outsider, matchId)).status).toBe(404);
    });
  });

  describe('un partido cerrado no se cancela ni se edita (AC-8)', () => {
    async function closedMatch(): Promise<string> {
      const matchId = finished();
      await put(actors.proposer, matchId, { home: 1, away: 0 });
      await put(actors.rivalCaptain, matchId, { home: 1, away: 0 });
      return matchId;
    }

    it.each([['proposer'], ['rivalCaptain']] as const)('DELETE por %s → 409 MATCH_ALREADY_CLOSED y no cambia nada', async (who) => {
      const matchId = await closedMatch();
      const before = JSON.stringify(__storedMatchById(matchId));
      const res = await request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearer(actors[who]));
      expect(res.status).toBe(409);
      expect(res.body.errors).toEqual([
        { field: 'match', code: 'MATCH_ALREADY_CLOSED', message: 'El partido ya está cerrado' },
      ]);
      expect(JSON.stringify(__storedMatchById(matchId))).toBe(before);
    });

    it('aunque el reloj dijera que aún no empieza, el UPDATE de cancelar exige closureStatus NULL', async () => {
      const matchId = await closedMatch();
      // Reloj atrasado: "todavía no empieza". La regla de cierre manda igual.
      jest.spyOn(clock, 'now').mockReturnValue(new Date(NOW.getTime() - 48 * HOUR));
      const res = await request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearer(actors.proposer));
      expect(res.status).toBe(409);
      expect(res.body.errors[0].code).toBe('MATCH_ALREADY_CLOSED');
      expect(__storedMatchById(matchId)).toMatchObject({ status: 'confirmado', closureStatus: 'jugado' });
    });

    it('cerrado entre la lectura y la escritura del cancel → el updateMany no escribe (409)', async () => {
      const matchId = seedSidedMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() + 48 * HOUR),
      }).id;
      const original = mockPrisma.match.updateMany.bind(mockPrisma.match);
      jest.spyOn(mockPrisma.match, 'updateMany').mockImplementation(async (args) => {
        Object.assign(storedRow(matchId), { closureStatus: 'jugado', resultHome: 1, resultAway: 0, closedAt: NOW });
        return original(args);
      });
      const res = await request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearer(actors.proposer));
      expect(res.status).toBe(409);
      expect(res.body.errors[0].code).toBe('MATCH_ALREADY_CLOSED');
      expect(__storedMatchById(matchId)?.status).toBe('confirmado');
    });

    it('no existe edición: PATCH y PUT sobre el partido → 404; accept/reject → 409', async () => {
      const matchId = await closedMatch();
      const before = JSON.stringify(__storedMatchById(matchId));
      const auth = bearer(actors.proposer);
      expect((await request(app).patch(`/api/matches/${matchId}`).set('Authorization', auth).send({ startAt: 'x' })).status).toBe(404);
      expect((await request(app).put(`/api/matches/${matchId}`).set('Authorization', auth).send({})).status).toBe(404);
      expect((await request(app).delete(`/api/matches/${matchId}/result`).set('Authorization', auth)).status).toBe(404);
      for (const action of ['accept', 'reject']) {
        const res = await request(app).post(`/api/matches/${matchId}/${action}`).set('Authorization', bearer(actors.rivalCaptain));
        expect(res.status).toBe(409);
      }
      expect(JSON.stringify(__storedMatchById(matchId))).toBe(before);
    });
  });

  describe('GET /api/matches?pendingResult=true (AC-7)', () => {
    function list(user: TestUser, query = 'pendingResult=true'): request.Test {
      return request(app).get(`/api/matches?${query}`).set('Authorization', bearer(user));
    }

    it('solo confirmados terminados sin cerrar donde soy capitán', async () => {
      const pending = finished(2);
      const waitingRival = finished(5);
      const closed = finished(8);
      finished(11, 'cancelado');
      finished(14, 'propuesto');
      seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado', startAt: new Date(NOW.getTime() + 24 * HOUR) });
      seedLegacyMatch(scenario, actors.proposer.id, { status: 'confirmado', startAt: new Date(NOW.getTime() - 30 * HOUR) });
      await put(actors.proposer, waitingRival, { home: 1, away: 0 });
      await put(actors.proposer, closed, { home: 1, away: 0 });
      await put(actors.rivalCaptain, closed, { home: 1, away: 0 });

      for (const captain of [actors.proposer, actors.rivalCaptain]) {
        const res = await list(captain);
        expect(res.status).toBe(200);
        expect(res.body.data.total).toBe(2);
        // Orden habitual: startAt asc.
        expect(res.body.data.matches.map((m: { id: string }) => m.id)).toEqual([waitingRival, pending]);
      }
    });

    it('un jugador o un ajeno no tienen pendientes; sin el flag el listado es el de siempre', async () => {
      finished(2);
      expect((await list(actors.proposerPlayer)).body.data).toMatchObject({ matches: [], total: 0 });
      expect((await list(actors.outsider)).body.data).toMatchObject({ matches: [], total: 0 });
      expect((await list(actors.proposerPlayer, 'pendingResult=false')).body.data.total).toBe(1);
      expect((await list(actors.proposerPlayer, '')).body.data.total).toBe(1);
    });

    it('se combina con scope; cada ítem trae `closure` (SCRUM-199)', async () => {
      const matchId = finished(2);
      const sent = await list(actors.proposer, 'pendingResult=true&scope=sent');
      expect(sent.body.data.matches.map((m: { id: string }) => m.id)).toEqual([matchId]);
      expect(sent.body.data.matches[0].closure).toEqual({ status: 'PENDING', myReport: null, rivalReport: null, result: null });
      expect((await list(actors.proposer, 'pendingResult=true&scope=received')).body.data.total).toBe(0);
      expect((await list(actors.rivalCaptain, 'pendingResult=true&scope=received')).body.data.total).toBe(1);
    });

    it('SCRUM-199: `closure` de cada ítem = el del detalle, relativo a quien consulta, con UNA consulta de reportes', async () => {
      const pending = finished(2);
      const waiting = finished(5);
      const disputed = finished(8);
      const played = finished(11);
      await put(actors.proposer, waiting, { home: 2, away: 1 });
      await put(actors.proposer, disputed, { home: 2, away: 1 });
      await put(actors.rivalCaptain, disputed, { home: 0, away: 0 });
      await put(actors.proposer, played, { home: 3, away: 3 });
      await put(actors.rivalCaptain, played, { home: 3, away: 3 });
      const future = seedSidedMatch(scenario, actors.proposer.id, {
        status: 'confirmado',
        startAt: new Date(NOW.getTime() + 24 * HOUR),
      }).id;

      const findReports = jest.spyOn(mockPrisma.matchResultReport, 'findMany');
      for (const user of [actors.proposer, actors.rivalCaptain, actors.proposerPlayer]) {
        findReports.mockClear();
        const res = await list(user, '');
        expect(res.status).toBe(200);
        // Una sola lectura de reportes por página (sin N+1); ninguna para quien no es capitán.
        expect(findReports).toHaveBeenCalledTimes(user === actors.proposerPlayer ? 0 : 1);
        for (const item of res.body.data.matches as { id: string; closure: unknown }[]) {
          const one = await detail(user, item.id);
          expect({ id: item.id, closure: item.closure }).toEqual({ id: item.id, closure: one.body.data.closure });
        }
        const byId = new Map(
          (res.body.data.matches as { id: string; closure: { status: string } | null }[]).map((m) => [m.id, m.closure]),
        );
        expect(byId.get(future)).toBeNull();
        if (user === actors.proposerPlayer) {
          expect([pending, waiting, disputed].map((id) => byId.get(id)?.status)).toEqual(['PENDING', 'PENDING', 'PENDING']);
        }
      }
      const mine = new Map(
        ((await list(actors.rivalCaptain, '')).body.data.matches as { id: string; closure: unknown }[]).map((m) => [
          m.id,
          m.closure,
        ]),
      );
      expect(mine.get(pending)).toEqual({ status: 'PENDING', myReport: null, rivalReport: null, result: null });
      expect(mine.get(waiting)).toEqual({
        status: 'WAITING_ME',
        myReport: null,
        rivalReport: { home: 2, away: 1, notPlayed: false },
        result: null,
      });
      expect(mine.get(disputed)).toMatchObject({ status: 'DISPUTED' });
      expect(mine.get(played)).toMatchObject({ status: 'PLAYED', result: { home: 3, away: 3 } });
      // pendingResult conserva su semántica: el jugado no aparece.
      const pendingList = await list(actors.rivalCaptain);
      expect(pendingList.body.data.matches.map((m: { closure: { status: string } }) => m.closure.status).sort()).toEqual(
        ['DISPUTED', 'PENDING', 'WAITING_ME'],
      );
    });

    it('valor inválido → 400', async () => {
      const res = await list(actors.proposer, 'pendingResult=1');
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'pendingResult', message: 'pendingResult debe ser "true" o "false"' }]);
    });
  });

  describe('GET /api/matches/head-to-head (AC-6)', () => {
    function h2h(user: TestUser | null, query: string): request.Test {
      const req = request(app).get(`/api/matches/head-to-head?${query}`);
      return user ? req.set('Authorization', bearer(user)) : req;
    }

    it('sin token → 401; no se confunde con /:matchId', async () => {
      expect((await h2h(null, `teamA=${scenario.proposerTeamId}&teamB=${scenario.rivalTeamId}`)).status).toBe(401);
    });

    it.each([[''], ['teamA=a1'], ['teamA=a1&teamB=a1'], ['teamA=a1&teamB=b1&x=1'], ['teamA=a1&teamA=a2&teamB=b1'], ['teamA=a b&teamB=b1']])(
      'query "%s" → 400',
      async (query) => {
        const raw = jest.spyOn(mockPrisma, '$queryRaw');
        const res = await h2h(actors.proposer, query);
        expect(res.status).toBe(400);
        expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
        expect(raw).not.toHaveBeenCalled();
      },
    );

    it('miembro de uno de los dos equipos (cualquier rol, en cualquier orden) → 200 con los 4 contadores', async () => {
      const raw = jest
        .spyOn(mockPrisma, '$queryRaw')
        .mockResolvedValue([{ teamAWins: 2, teamBWins: 1, draws: 3, played: 6 }] as never);
      for (const [user, a, b] of [
        [actors.proposer, scenario.proposerTeamId, scenario.rivalTeamId],
        [actors.rivalPlayer, scenario.proposerTeamId, scenario.rivalTeamId],
        [actors.proposerPlayer, scenario.rivalTeamId, scenario.proposerTeamId],
      ] as const) {
        const res = await h2h(user, `teamA=${a}&teamB=${b}`);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ status: 'success', data: { teamAWins: 2, teamBWins: 1, draws: 3, played: 6 } });
      }
      expect(raw).toHaveBeenCalledTimes(3);
      const sql = raw.mock.calls[0][0] as unknown as { values: unknown[] };
      expect(sql.values).toEqual([scenario.rivalTeamId, scenario.proposerTeamId]);
    });

    it('sin partidos → todo en 0 (también si la consulta no devolviera fila)', async () => {
      const zeros = { teamAWins: 0, teamBWins: 0, draws: 0, played: 0 };
      const query = `teamA=${scenario.proposerTeamId}&teamB=${scenario.rivalTeamId}`;
      jest.spyOn(mockPrisma, '$queryRaw').mockResolvedValueOnce([zeros] as never);
      expect((await h2h(actors.proposer, query)).body.data).toEqual(zeros);
      jest.spyOn(mockPrisma, '$queryRaw').mockResolvedValueOnce([] as never);
      expect((await h2h(actors.proposer, query)).body.data).toEqual(zeros);
    });

    it('quien no es miembro de ninguno → 403 sin consultar; igual si los equipos no existen', async () => {
      const raw = jest.spyOn(mockPrisma, '$queryRaw');
      const other = __seedTeam({ name: 'Otros', sport: 'futbol' });
      const res = await h2h(actors.outsider, `teamA=${scenario.proposerTeamId}&teamB=${scenario.rivalTeamId}`);
      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Solo los miembros de uno de los dos equipos pueden ver su historial');
      expect((await h2h(actors.proposer, `teamA=${other.id}&teamB=no-existe`)).status).toBe(403);
      expect((await h2h(actors.proposer, 'teamA=no-existe-1&teamB=no-existe-2')).status).toBe(403);
      expect(raw).not.toHaveBeenCalled();
    });
  });

  it('mock: un reporte sembrado de un equipo ajeno al partido no aparece como mío ni del rival', async () => {
    const matchId = finished();
    __seedResultReport({ matchId, teamId: 'equipo-ajeno', home: 9, away: 9 });
    expect((await detail(actors.proposer, matchId)).body.data.closure).toEqual({
      status: 'PENDING',
      myReport: null,
      rivalReport: null,
      result: null,
    });
  });
});
