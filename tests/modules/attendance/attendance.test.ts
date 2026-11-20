import request from 'supertest';
import {
  bearer,
  createTestApp,
  freezeMatchesClock,
  seedProposalWorld,
  seedSidedMatch,
  seedUser,
  type ProposalActors,
  type ProposalScenario,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import {
  __lockTimeoutSets,
  __rawLockLog,
  __resetMockPrisma,
  __seedAttendance,
  __seedCallup,
  __seedTeamMember,
  __storedAttendance,
  __storedMatches,
  __storedNotifications,
  __storedTeamMembers,
  __transactionOptions,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';
import { TX_OPTIONS } from '../../../src/config/transactions';
import { ATTENDANCE_WRITE_RATE_LIMIT } from '../../../src/modules/attendance/routes';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-228 (asistencia al partido, match-path + security): GET / PUT
 * /matches/:id/attendance. Unit con el mock de Prisma (sin rollback ni
 * concurrencia reales): las carreras, las FKs y el CASCADE se prueban en
 * tests/integration/attendance*.int.test.ts.
 */
const NOW = new Date('2029-10-20T12:00:00.000Z');
const HOUR = 3600_000;
const NOT_FOUND = { status: 'error', message: 'Partido no encontrado' };
const NOT_AVAILABLE = [
  {
    field: 'match',
    code: 'ATTENDANCE_NOT_AVAILABLE',
    message: 'La asistencia se registra cuando el partido confirmado ya terminó, y no si se cerró como no jugado',
  },
];

describe('Asistencia al partido (SCRUM-228)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;
  let matchId: string;

  beforeEach(async () => {
    freezeMatchesClock(NOW);
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
    // Confirmado que terminó hace 2 horas (duró 1 h).
    matchId = seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado', startAt: new Date(NOW.getTime() - 3 * HOUR) }).id;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const url = (id = matchId): string => `/api/matches/${id}/attendance`;
  const get = (user: TestUser, query = '', id = matchId): request.Test =>
    request(app).get(`${url(id)}${query}`).set('Authorization', bearer(user));
  const put = (user: TestUser, body: unknown, id = matchId): request.Test =>
    request(app).put(url(id)).set('Authorization', bearer(user)).send(body as object);

  const came = (user: TestUser): { userId: string; attended: boolean } => ({ userId: user.id, attended: true });
  const missed = (user: TestUser): { userId: string; attended: boolean } => ({ userId: user.id, attended: false });

  /** Fila VIVA del partido en el store (no una copia). */
  function storedMatch(): ReturnType<typeof __storedMatches>[number] {
    const match = __storedMatches().find((m) => m.id === matchId);
    if (!match) throw new Error('partido no sembrado');
    return match;
  }

  function setRole(teamId: string, userId: string, role: string): void {
    const member = __storedTeamMembers().find((m) => m.teamId === teamId && m.userId === userId);
    if (!member) throw new Error('membresía no sembrada');
    member.role = role;
  }

  function closeAs(closureStatus: 'jugado' | 'no_jugado'): void {
    Object.assign(
      storedMatch(),
      closureStatus === 'jugado'
        ? { closureStatus, resultHome: 2, resultAway: 1, closedAt: NOW }
        : { closureStatus, resultHome: null, resultAway: null, closedAt: NOW },
    );
  }

  const rowsOf = (teamId: string): { userId: string; attended: boolean }[] =>
    __storedAttendance()
      .filter((row) => row.teamId === teamId)
      .map(({ userId, attended }) => ({ userId, attended }));

  describe('autenticación e ids', () => {
    it('sin token → 401 en las dos rutas', async () => {
      expect((await request(app).get(url())).status).toBe(401);
      expect((await request(app).put(url()).send({ players: [] })).status).toBe(401);
    });

    it('id de partido inválido → 400 en las dos rutas', async () => {
      expect((await get(actors.proposer, '', 'id inválido!')).status).toBe(400);
      expect((await put(actors.proposer, { players: [] }, 'id inválido!')).status).toBe(400);
    });

    it('otros métodos sobre la ruta siguen de largo al router de partidos (404 genérico)', async () => {
      const res = await request(app).post(url()).set('Authorization', bearer(actors.proposer)).send({});
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/matches/:matchId/attendance', () => {
    it('sin convocatoria: la lista son los miembros actuales con role null; nada guardado', async () => {
      const res = await get(actors.proposer);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'success',
        data: {
          teamId: scenario.proposerTeamId,
          canEdit: true,
          saved: false,
          players: [
            { userId: actors.proposer.id, name: 'Capitán A', role: null, attended: null },
            { userId: actors.proposerPlayer.id, name: 'Jugador A', role: null, attended: null },
          ],
          counts: { attended: 0, missed: 0 },
        },
      });
    });

    it('con convocatoria: la lista son SOLO los convocados, con su puesto', async () => {
      const third = await seedUser('tercero.a@fenix.app', 'Tercero A');
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: third.id });
      __seedCallup({ matchId, teamId: scenario.proposerTeamId, userId: actors.proposerPlayer.id, role: 'titular' });
      __seedCallup({ matchId, teamId: scenario.proposerTeamId, userId: actors.proposer.id, role: 'banca' });
      __seedAttendance({ matchId, teamId: scenario.proposerTeamId, userId: actors.proposerPlayer.id, attended: true });
      const res = await get(actors.proposer);
      expect(res.body.data).toEqual({
        teamId: scenario.proposerTeamId,
        canEdit: true,
        saved: true,
        players: [
          { userId: actors.proposerPlayer.id, name: 'Jugador A', role: 'titular', attended: true },
          { userId: actors.proposer.id, name: 'Capitán A', role: 'banca', attended: null },
        ],
        counts: { attended: 1, missed: 0 },
      });
      expect(JSON.stringify(res.body)).not.toContain(third.id);
    });

    it('un jugador la ve en solo lectura (canEdit false), sin correos', async () => {
      __seedAttendance({ matchId, teamId: scenario.proposerTeamId, userId: actors.proposer.id, attended: false });
      const res = await get(actors.proposerPlayer);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ canEdit: false, saved: true, counts: { attended: 0, missed: 1 } });
      expect(JSON.stringify(res.body)).not.toContain('@');
    });

    it('solo la ve el propio equipo: el rival recibe la SUYA y, si pide la nuestra con teamId, 404', async () => {
      __seedAttendance({ matchId, teamId: scenario.proposerTeamId, userId: actors.proposer.id, attended: true });
      for (const rival of [actors.rivalCaptain, actors.rivalPlayer]) {
        const own = await get(rival);
        expect(own.body.data).toMatchObject({ teamId: scenario.rivalTeamId, saved: false, counts: { attended: 0, missed: 0 } });
        expect(JSON.stringify(own.body)).not.toContain(actors.proposer.id);
        const foreign = await get(rival, `?teamId=${scenario.proposerTeamId}`);
        expect(foreign.status).toBe(404);
        expect(foreign.body).toEqual(NOT_FOUND);
      }
      expect((await get(actors.proposer, '?teamId=mock-team-99')).body).toEqual(NOT_FOUND);
    });

    it('tercero, partido inexistente y ex miembro → el MISMO 404', async () => {
      expect((await get(actors.outsider)).body).toEqual(NOT_FOUND);
      expect((await get(actors.proposer, '', 'no-existe')).body).toEqual(NOT_FOUND);
      await mockPrisma.teamMember.deleteMany({ where: { teamId: scenario.proposerTeamId, userId: actors.proposerPlayer.id } });
      const ex = await get(actors.proposerPlayer);
      expect(ex.status).toBe(404);
      expect(ex.body).toEqual(NOT_FOUND);
    });

    it('teamId de MI equipo → 200; parámetro desconocido → 400', async () => {
      expect((await get(actors.proposerPlayer, `?teamId=${scenario.proposerTeamId}`)).status).toBe(200);
      expect((await get(actors.proposer, '?otro=1')).status).toBe(400);
    });

    it.each([['propuesto'], ['rechazado'], ['cancelado']])('partido %s → 409 ATTENDANCE_NOT_AVAILABLE', async (status) => {
      storedMatch().status = status;
      const res = await get(actors.proposer);
      expect(res.status).toBe(409);
      expect(res.body.errors).toEqual(NOT_AVAILABLE);
    });

    it('confirmado que todavía no termina → 409; en el instante exacto del término ya está disponible', async () => {
      Object.assign(storedMatch(), { startAt: new Date(NOW.getTime() - HOUR), endAt: new Date(NOW.getTime() + 1) });
      expect((await get(actors.proposer)).body.errors).toEqual(NOT_AVAILABLE);
      storedMatch().endAt = new Date(NOW.getTime());
      expect((await get(actors.proposer)).status).toBe(200);
    });

    it('cerrado como "no se jugó" → 409; cerrado como jugado → disponible', async () => {
      closeAs('no_jugado');
      expect((await get(actors.proposer)).body.errors).toEqual(NOT_AVAILABLE);
      closeAs('jugado');
      expect((await get(actors.proposer)).status).toBe(200);
    });

    it('el 404 va antes que el 409: un tercero no aprende el estado del partido', async () => {
      storedMatch().status = 'cancelado';
      expect((await get(actors.outsider)).body).toEqual(NOT_FOUND);
    });
  });

  describe('usuario miembro de los dos equipos', () => {
    let both: TestUser;

    beforeEach(async () => {
      both = await seedUser('doble@fenix.app', 'Doble Camiseta');
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: both.id });
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: both.id });
    });

    it('sin teamId → 400 TEAM_REQUIRED en las dos rutas, sin escribir', async () => {
      for (const res of [await get(both), await put(both, { players: [] })]) {
        expect(res.status).toBe(400);
        expect(res.body.errors).toEqual([
          { field: 'teamId', code: 'TEAM_REQUIRED', message: 'Integras los dos equipos del partido: indica teamId' },
        ]);
      }
      expect(__storedAttendance()).toEqual([]);
    });

    it('con teamId → ve la de ese equipo; capitán de los dos guarda una por vez', async () => {
      expect((await get(both, `?teamId=${scenario.proposerTeamId}`)).body.data.teamId).toBe(scenario.proposerTeamId);
      expect((await get(both, `?teamId=${scenario.rivalTeamId}`)).body.data.teamId).toBe(scenario.rivalTeamId);
      setRole(scenario.rivalTeamId, actors.rivalCaptain.id, 'jugador');
      setRole(scenario.rivalTeamId, both.id, 'capitan');
      const res = await put(both, { teamId: scenario.rivalTeamId, players: [came(actors.rivalPlayer), missed(both)] });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ teamId: scenario.rivalTeamId, saved: true, counts: { attended: 1, missed: 1 } });
      expect(rowsOf(scenario.proposerTeamId)).toEqual([]);
      // En el otro equipo es jugador: no guarda.
      expect((await put(both, { teamId: scenario.proposerTeamId, players: [] })).status).toBe(403);
    });
  });

  describe('PUT /api/matches/:matchId/attendance', () => {
    it('capitán guarda: 200 con el Attendance, filas creadas y locks en orden (capitanía → partido)', async () => {
      const res = await put(actors.proposer, { players: [came(actors.proposer), missed(actors.proposerPlayer)] });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        teamId: scenario.proposerTeamId,
        canEdit: true,
        saved: true,
        players: [
          { userId: actors.proposer.id, name: 'Capitán A', role: null, attended: true },
          { userId: actors.proposerPlayer.id, name: 'Jugador A', role: null, attended: false },
        ],
        counts: { attended: 1, missed: 1 },
      });
      expect(rowsOf(scenario.proposerTeamId)).toEqual([
        { userId: actors.proposer.id, attended: true },
        { userId: actors.proposerPlayer.id, attended: false },
      ]);
      // Sin locks de Team: solo el partido (la capitanía se bloquea con un UPDATE no-op).
      expect(__rawLockLog()).toEqual(['match:share']);
      expect(__lockTimeoutSets()).toBe(1);
      expect(__transactionOptions()).toEqual([TX_OPTIONS]);
    });

    it('reemplaza y se puede corregir: cambia marcas, y quien no viene (o viene con null) queda sin marcar', async () => {
      await put(actors.proposer, { players: [came(actors.proposer), missed(actors.proposerPlayer)] });
      const corrected = await put(actors.proposer, { players: [missed(actors.proposer), came(actors.proposerPlayer)] });
      expect(corrected.body.data.counts).toEqual({ attended: 1, missed: 1 });
      expect(rowsOf(scenario.proposerTeamId)).toEqual([
        { userId: actors.proposer.id, attended: false },
        { userId: actors.proposerPlayer.id, attended: true },
      ]);

      const partial = await put(actors.proposer, { players: [{ userId: actors.proposer.id, attended: null }, came(actors.proposerPlayer)] });
      expect(partial.body.data.players).toEqual([
        { userId: actors.proposer.id, name: 'Capitán A', role: null, attended: null },
        { userId: actors.proposerPlayer.id, name: 'Jugador A', role: null, attended: true },
      ]);
      expect(rowsOf(scenario.proposerTeamId)).toEqual([{ userId: actors.proposerPlayer.id, attended: true }]);

      const cleared = await put(actors.proposer, { players: [] });
      expect(cleared.body.data).toMatchObject({ saved: false, counts: { attended: 0, missed: 0 } });
      expect(__storedAttendance()).toEqual([]);
    });

    it('guardar lo mismo dos veces es idempotente (sin escrituras)', async () => {
      const body = { players: [came(actors.proposer), missed(actors.proposerPlayer)] };
      await put(actors.proposer, body);
      const before = JSON.stringify(__storedAttendance());
      const deleteMany = jest.spyOn(mockPrisma.matchAttendance, 'deleteMany');
      const updateMany = jest.spyOn(mockPrisma.matchAttendance, 'updateMany');
      const createMany = jest.spyOn(mockPrisma.matchAttendance, 'createMany');
      expect((await put(actors.proposer, body)).status).toBe(200);
      expect(JSON.stringify(__storedAttendance())).toBe(before);
      expect(deleteMany).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
      expect(createMany).not.toHaveBeenCalled();
    });

    it('la asistencia de un equipo no toca la del otro', async () => {
      await put(actors.proposer, { players: [came(actors.proposer)] });
      expect((await put(actors.rivalCaptain, { players: [came(actors.rivalPlayer)] })).status).toBe(200);
      expect((await put(actors.rivalCaptain, { players: [] })).status).toBe(200);
      expect(__storedAttendance().map((row) => row.teamId)).toEqual([scenario.proposerTeamId]);
    });

    it.each([['proposerPlayer'], ['rivalPlayer']] as const)('%s (jugador, no capitán) → 403 y no escribe', async (who) => {
      const res = await put(actors[who], { players: [came(actors[who])] });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ status: 'error', message: 'Solo el capitán del equipo puede registrar la asistencia' });
      expect(__storedAttendance()).toEqual([]);
    });

    it('el capitán rival no escribe la nuestra (teamId ajeno → 404); tercero y partido inexistente → 404', async () => {
      const rival = await put(actors.rivalCaptain, { teamId: scenario.proposerTeamId, players: [came(actors.proposer)] });
      expect(rival.body).toEqual(NOT_FOUND);
      expect((await put(actors.outsider, { players: [] })).body).toEqual(NOT_FOUND);
      expect((await put(actors.proposer, { players: [] }, 'no-existe')).body).toEqual(NOT_FOUND);
      expect(__storedAttendance()).toEqual([]);
    });

    it('el dueño del partido que ya no es capitán → 403; el capitán nuevo sí guarda', async () => {
      setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
      setRole(scenario.proposerTeamId, actors.proposerPlayer.id, 'capitan');
      expect((await put(actors.proposer, { players: [] })).status).toBe(403);
      expect((await put(actors.proposerPlayer, { players: [came(actors.proposer)] })).status).toBe(200);
    });

    it('sin convocatoria: alguien que no es miembro actual (rival, tercero o inexistente) → 422 NOT_IN_LIST sin escribir', async () => {
      await put(actors.proposer, { players: [came(actors.proposer)] });
      for (const stranger of [actors.rivalPlayer.id, actors.outsider.id, 'no-existe']) {
        const res = await put(actors.proposer, { players: [missed(actors.proposer), { userId: stranger, attended: true }] });
        expect(res.status).toBe(422);
        expect(res.body.errors).toEqual([
          { field: 'players', code: 'NOT_IN_LIST', message: 'Solo puedes marcar a jugadores de la lista de este partido' },
        ]);
      }
      expect(rowsOf(scenario.proposerTeamId)).toEqual([{ userId: actors.proposer.id, attended: true }]);
    });

    it('con convocatoria: un miembro NO convocado está fuera de la lista → 422 (también si viene con null)', async () => {
      __seedCallup({ matchId, teamId: scenario.proposerTeamId, userId: actors.proposer.id, role: 'titular' });
      for (const attended of [true, null]) {
        const res = await put(actors.proposer, { players: [came(actors.proposer), { userId: actors.proposerPlayer.id, attended }] });
        expect(res.status).toBe(422);
        expect(res.body.errors[0].code).toBe('NOT_IN_LIST');
      }
      expect(__storedAttendance()).toEqual([]);
      const ok = await put(actors.proposer, { players: [came(actors.proposer)] });
      expect(ok.body.data.players).toEqual([{ userId: actors.proposer.id, name: 'Capitán A', role: 'titular', attended: true }]);
    });

    it('ex miembro: al salir del equipo su marca desaparece y no se lo puede volver a marcar', async () => {
      await put(actors.proposer, { players: [came(actors.proposer), came(actors.proposerPlayer)] });
      const removed = await request(app)
        .delete(`/api/teams/${scenario.proposerTeamId}/members/${actors.proposerPlayer.id}`)
        .set('Authorization', bearer(actors.proposer));
      expect(removed.status).toBe(204);
      const view = (await get(actors.proposer)).body.data;
      expect(view.players.map((p: { userId: string }) => p.userId)).toEqual([actors.proposer.id]);
      expect(view.counts).toEqual({ attended: 1, missed: 0 });
      expect((await put(actors.proposer, { players: [came(actors.proposerPlayer)] })).status).toBe(422);
    });

    it('validación del cuerpo → 400 con el detalle, sin escribir', async () => {
      const res = await put(actors.proposer, { players: [came(actors.proposer), came(actors.proposer)], extra: true });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Datos de asistencia inválidos');
      expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual(['extra', 'players[1].userId']);
      expect((await put(actors.proposer, { players: [{ userId: actors.proposer.id, attended: 'si' }] })).status).toBe(400);
      expect(__storedAttendance()).toEqual([]);
    });

    it.each([['propuesto'], ['rechazado'], ['cancelado']])('partido %s → 409 ATTENDANCE_NOT_AVAILABLE sin escribir', async (status) => {
      storedMatch().status = status;
      const res = await put(actors.proposer, { players: [came(actors.proposer)] });
      expect(res.status).toBe(409);
      expect(res.body.errors).toEqual(NOT_AVAILABLE);
      expect(__storedAttendance()).toEqual([]);
    });

    it('confirmado sin terminar → 409; cerrado como "no se jugó" → 409; en disputa o cerrado como jugado → se guarda', async () => {
      const original = storedMatch().endAt;
      storedMatch().endAt = new Date(NOW.getTime() + HOUR);
      expect((await put(actors.proposer, { players: [came(actors.proposer)] })).body.errors).toEqual(NOT_AVAILABLE);
      storedMatch().endAt = original;
      closeAs('no_jugado');
      expect((await put(actors.proposer, { players: [came(actors.proposer)] })).body.errors).toEqual(NOT_AVAILABLE);
      expect(__storedAttendance()).toEqual([]);
      closeAs('jugado');
      expect((await put(actors.proposer, { players: [came(actors.proposer)] })).status).toBe(200);
    });

    describe('re-verificación DENTRO de la transacción', () => {
      it('dejé de ser capitán entre el pre-chequeo y el lock → 403 sin escribir', async () => {
        jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async () => {
          setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
          return { count: 0 };
        });
        expect((await put(actors.proposer, { players: [came(actors.proposer)] })).status).toBe(403);
        expect(__storedAttendance()).toEqual([]);
        expect(__rawLockLog()).toEqual([]);
      });

      it('me quitaron del equipo entre el pre-chequeo y el lock → 404', async () => {
        jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async () => {
          await mockPrisma.teamMember.deleteMany({ where: { teamId: scenario.proposerTeamId, userId: actors.proposer.id } });
          return { count: 0 };
        });
        expect((await put(actors.proposer, { players: [came(actors.proposerPlayer)] })).body).toEqual(NOT_FOUND);
        expect(__storedAttendance()).toEqual([]);
      });

      it('los capitanes lo cerraron como "no se jugó" mientras esperaba el lock → 409 con el cierre VIGENTE', async () => {
        const realQueryRaw = mockPrisma.$queryRaw.bind(mockPrisma);
        jest.spyOn(mockPrisma, '$queryRaw').mockImplementation(async (query) => {
          closeAs('no_jugado');
          return realQueryRaw(query);
        });
        const res = await put(actors.proposer, { players: [came(actors.proposer)] });
        expect(res.status).toBe(409);
        expect(res.body.errors).toEqual(NOT_AVAILABLE);
        expect(__storedAttendance()).toEqual([]);
      });

      it('el partido desapareció bajo el lock → 404', async () => {
        jest.spyOn(mockPrisma, '$queryRaw').mockResolvedValue([]);
        expect((await put(actors.proposer, { players: [] })).body).toEqual(NOT_FOUND);
      });

      it('la lista se lee bajo los locks: quien salió del equipo en el medio queda fuera → 422', async () => {
        const realQueryRaw = mockPrisma.$queryRaw.bind(mockPrisma);
        jest.spyOn(mockPrisma, '$queryRaw').mockImplementation(async (query) => {
          await mockPrisma.teamMember.deleteMany({ where: { teamId: scenario.proposerTeamId, userId: actors.proposerPlayer.id } });
          return realQueryRaw(query);
        });
        const res = await put(actors.proposer, { players: [came(actors.proposerPlayer)] });
        expect(res.status).toBe(422);
        expect(res.body.errors[0].code).toBe('NOT_IN_LIST');
      });

      it('la FK rechaza a quien dejó de ser miembro (P2003) → 422, no 500', async () => {
        const fk = Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' });
        jest.spyOn(mockPrisma.matchAttendance, 'createMany').mockRejectedValue(fk);
        const res = await put(actors.proposer, { players: [came(actors.proposerPlayer)] });
        expect(res.status).toBe(422);
        expect(res.body.errors[0].code).toBe('NOT_IN_LIST');
      });

      it('cualquier otro error de la base se propaga (500 genérico, sin detalles)', async () => {
        jest.spyOn(mockPrisma.matchAttendance, 'createMany').mockRejectedValue(new Error('boom'));
        const res = await put(actors.proposer, { players: [came(actors.proposerPlayer)] });
        expect(res.status).toBe(500);
        expect(res.body.message).toBe('Internal server error');
      });
    });

    it('sin notificaciones: guardar, corregir y borrar la asistencia no avisa a nadie', async () => {
      await put(actors.proposer, { players: [came(actors.proposer), missed(actors.proposerPlayer)] });
      await put(actors.proposer, { players: [missed(actors.proposer)] });
      await put(actors.proposer, { players: [] });
      await put(actors.rivalCaptain, { players: [missed(actors.rivalPlayer)] });
      expect(__storedNotifications()).toEqual([]);
    });

    it('sin plazo: se puede registrar mucho después, mientras el partido haya terminado', async () => {
      jest.spyOn(clock, 'now').mockReturnValue(new Date(NOW.getTime() + 30 * 24 * HOUR));
      expect((await put(actors.proposer, { players: [came(actors.proposer)] })).status).toBe(200);
    });

    it(`rate limit: ${ATTENDANCE_WRITE_RATE_LIMIT} escrituras por minuto y por usuario; otro usuario no se ve afectado`, async () => {
      for (let i = 0; i < ATTENDANCE_WRITE_RATE_LIMIT; i += 1) {
        expect((await put(actors.proposer, { players: [] })).status).toBe(200);
      }
      const limited = await put(actors.proposer, { players: [] });
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ status: 'error', message: 'Vas muy rápido. Espera un minuto y vuelve a intentarlo.' });
      expect((await put(actors.rivalCaptain, { players: [] })).status).toBe(200);
      expect((await get(actors.proposer)).status).toBe(200);
    });
  });
});
