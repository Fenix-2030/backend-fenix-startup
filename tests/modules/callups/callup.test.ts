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
  __seedCallup,
  __seedTeamMember,
  __storedCallups,
  __storedMatches,
  __storedNotifications,
  __storedTeamMembers,
  __transactionOptions,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';
import { TX_OPTIONS } from '../../../src/config/transactions';
import { CALLUP_WRITE_RATE_LIMIT } from '../../../src/modules/callups/routes';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-226 (convocatoria del partido, match-path + security): GET / PUT
 * /matches/:id/callup y POST /matches/:id/callup/response. Unit con el mock de
 * Prisma (sin rollback ni concurrencia reales): las carreras, los CHECK, las FKs
 * y el CASCADE se prueban en tests/integration/callups*.int.test.ts.
 */
const NOW = new Date('2029-10-20T12:00:00.000Z');
const HOUR = 3600_000;
const NOT_FOUND = { status: 'error', message: 'Partido no encontrado' };

describe('Convocatoria del partido (SCRUM-226)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;
  let matchId: string;

  beforeEach(async () => {
    freezeMatchesClock(NOW);
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
    matchId = seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado' }).id;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const url = (id = matchId): string => `/api/matches/${id}/callup`;
  const get = (user: TestUser, query = '', id = matchId): request.Test =>
    request(app).get(`${url(id)}${query}`).set('Authorization', bearer(user));
  const put = (user: TestUser, body: unknown, id = matchId): request.Test =>
    request(app).put(url(id)).set('Authorization', bearer(user)).send(body as object);
  const respond = (user: TestUser, body: unknown, id = matchId): request.Test =>
    request(app).post(`${url(id)}/response`).set('Authorization', bearer(user)).send(body as object);

  const titular = (user: TestUser): { userId: string; role: string } => ({ userId: user.id, role: 'titular' });
  const banca = (user: TestUser): { userId: string; role: string } => ({ userId: user.id, role: 'banca' });

  /** Convocatoria base del equipo A: capitán titular + jugador en banca. */
  async function saveTeamA(): Promise<void> {
    const res = await put(actors.proposer, { players: [titular(actors.proposer), banca(actors.proposerPlayer)] });
    expect(res.status).toBe(200);
  }

  /** Fila VIVA del partido en el store (no una copia). */
  function storedMatch(): ReturnType<typeof __storedMatches>[number] {
    const match = __storedMatches().find((m) => m.id === matchId);
    if (!match) throw new Error('partido no sembrado');
    return match;
  }

  function setStatus(status: string, startAt?: Date): void {
    const match = storedMatch();
    match.status = status;
    if (startAt) {
      match.startAt = startAt;
      match.endAt = new Date(startAt.getTime() + HOUR);
    }
  }

  function setRole(teamId: string, userId: string, role: string): void {
    const member = __storedTeamMembers().find((m) => m.teamId === teamId && m.userId === userId);
    if (!member) throw new Error('membresía no sembrada');
    member.role = role;
  }

  const callupNotifications = (): { userId: string; type: string; actorId: string | null }[] =>
    __storedNotifications()
      .filter((n) => n.type.startsWith('MATCH_CALLUP'))
      .map(({ userId, type, actorId }) => ({ userId, type, actorId }));

  describe('autenticación e ids', () => {
    it('sin token → 401 en las tres rutas', async () => {
      expect((await request(app).get(url())).status).toBe(401);
      expect((await request(app).put(url()).send({ players: [] })).status).toBe(401);
      expect((await request(app).post(`${url()}/response`).send({ response: 'voy' })).status).toBe(401);
    });

    it('id de partido inválido → 400 en las tres rutas', async () => {
      const bad = 'id inválido!';
      expect((await get(actors.proposer, '', bad)).status).toBe(400);
      expect((await put(actors.proposer, { players: [] }, bad)).status).toBe(400);
      expect((await respond(actors.proposer, { response: 'voy' }, bad)).status).toBe(400);
    });

    it('otros métodos sobre la ruta siguen de largo al router de partidos (404 genérico)', async () => {
      const res = await request(app).delete(url()).set('Authorization', bearer(actors.proposer));
      expect(res.status).toBe(404);
    });
  });

  describe('GET /api/matches/:matchId/callup', () => {
    it('sin convocatoria guardada: capitán → players [], canEdit y todo el plantel en notConvened', async () => {
      const res = await get(actors.proposer);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'success',
        data: {
          teamId: scenario.proposerTeamId,
          teamName: 'Los Pumas',
          canEdit: true,
          closed: false,
          players: [],
          counts: { titulares: 0, banca: 0, voy: 0, noPuedo: 0, sinResponder: 0 },
          mine: null,
          notConvened: [
            { userId: actors.proposer.id, name: 'Capitán A' },
            { userId: actors.proposerPlayer.id, name: 'Jugador A' },
          ],
        },
      });
    });

    it('jugador: ve la convocatoria de SU equipo, sin notConvened ni canEdit; nunca correos', async () => {
      await saveTeamA();
      const res = await get(actors.proposerPlayer);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        teamId: scenario.proposerTeamId,
        teamName: 'Los Pumas',
        canEdit: false,
        closed: false,
        players: [
          { userId: actors.proposer.id, name: 'Capitán A', isCaptain: true, role: 'titular', response: null, respondedAt: null },
          { userId: actors.proposerPlayer.id, name: 'Jugador A', isCaptain: false, role: 'banca', response: null, respondedAt: null },
        ],
        counts: { titulares: 1, banca: 1, voy: 0, noPuedo: 0, sinResponder: 2 },
        mine: { role: 'banca', response: null },
        notConvened: null,
      });
      expect(JSON.stringify(res.body)).not.toContain('@');
    });

    it('nadie ve la convocatoria del rival: cada equipo recibe SOLO la suya', async () => {
      await saveTeamA();
      for (const rival of [actors.rivalCaptain, actors.rivalPlayer]) {
        const res = await get(rival);
        expect(res.status).toBe(200);
        expect(res.body.data).toMatchObject({ teamId: scenario.rivalTeamId, teamName: 'Los Tigres', players: [] });
        expect(JSON.stringify(res.body)).not.toContain(actors.proposer.id);
        expect(JSON.stringify(res.body)).not.toContain(actors.proposerPlayer.id);
      }
    });

    it('pedir la del rival con teamId → el mismo 404 que un partido inexistente', async () => {
      await saveTeamA();
      for (const rival of [actors.rivalCaptain, actors.rivalPlayer]) {
        const res = await get(rival, `?teamId=${scenario.proposerTeamId}`);
        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
      }
      expect((await get(actors.proposer, `?teamId=${scenario.rivalTeamId}`)).body).toEqual(NOT_FOUND);
      // Un equipo que no es del partido, o que no existe: igual.
      expect((await get(actors.proposer, '?teamId=mock-team-99')).body).toEqual(NOT_FOUND);
    });

    it('teamId de MI equipo → 200 (es opcional si integro uno solo)', async () => {
      const res = await get(actors.proposerPlayer, `?teamId=${scenario.proposerTeamId}`);
      expect(res.status).toBe(200);
      expect(res.body.data.teamId).toBe(scenario.proposerTeamId);
    });

    it('tercero y partido inexistente → el MISMO 404', async () => {
      const outsider = await get(actors.outsider);
      const missing = await get(actors.proposer, '', 'no-existe');
      expect(outsider.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(outsider.body).toEqual(NOT_FOUND);
      expect(missing.body).toEqual(NOT_FOUND);
    });

    it('el dueño del partido que ya no integra ningún equipo → 404 (manda la membresía actual)', async () => {
      setRole(scenario.proposerTeamId, actors.proposerPlayer.id, 'capitan');
      await mockPrisma.teamMember.deleteMany({ where: { teamId: scenario.proposerTeamId, userId: actors.proposer.id } });
      expect((await get(actors.proposer)).body).toEqual(NOT_FOUND);
    });

    it('partido sin equipos enlazados (inconsistencia) → 404', async () => {
      await mockPrisma.matchTeam.deleteMany({ where: { matchId } });
      expect((await get(actors.proposer)).body).toEqual(NOT_FOUND);
    });

    it('parámetro desconocido o teamId repetido → 400', async () => {
      expect((await get(actors.proposer, '?otro=1')).status).toBe(400);
      const repeated = await get(actors.proposer, `?teamId=${scenario.proposerTeamId}&teamId=${scenario.rivalTeamId}`);
      expect(repeated.status).toBe(400);
      expect(repeated.body.errors[0].field).toBe('teamId');
    });

    it.each([
      ['rechazado', undefined],
      ['cancelado', undefined],
      ['confirmado', new Date(NOW.getTime())],
      ['propuesto', new Date(NOW.getTime() - HOUR)],
    ] as const)('partido %s (inicio %p) → closed: true y canEdit false; se sigue pudiendo leer', async (status, startAt) => {
      await saveTeamA();
      setStatus(status, startAt);
      const res = await get(actors.proposer);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ closed: true, canEdit: false });
      expect(res.body.data.players).toHaveLength(2);
      expect(res.body.data.notConvened).toEqual([]);
    });

    it('partido propuesto y sin empezar → abierta', async () => {
      setStatus('propuesto');
      expect((await get(actors.proposer)).body.data).toMatchObject({ closed: false, canEdit: true });
    });
  });

  describe('usuario miembro de los dos equipos', () => {
    let both: TestUser;

    beforeEach(async () => {
      both = await seedUser('doble@fenix.app', 'Doble Camiseta');
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: both.id });
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: both.id });
      __seedCallup({ matchId, teamId: scenario.proposerTeamId, userId: both.id, role: 'titular' });
      __seedCallup({ matchId, teamId: scenario.rivalTeamId, userId: both.id, role: 'banca' });
    });

    it('sin teamId → 400 TEAM_REQUIRED en las tres rutas, sin escribir', async () => {
      for (const res of [
        await get(both),
        await put(both, { players: [] }),
        await respond(both, { response: 'voy' }),
      ]) {
        expect(res.status).toBe(400);
        expect(res.body.errors).toEqual([
          { field: 'teamId', code: 'TEAM_REQUIRED', message: 'Integras los dos equipos del partido: indica teamId' },
        ]);
      }
      expect(__storedCallups().every((row) => row.response === null)).toBe(true);
      expect(__storedCallups()).toHaveLength(2);
    });

    it('con teamId → actúa por ese equipo y solo por ese', async () => {
      const asA = await get(both, `?teamId=${scenario.proposerTeamId}`);
      const asB = await get(both, `?teamId=${scenario.rivalTeamId}`);
      expect(asA.body.data).toMatchObject({ teamId: scenario.proposerTeamId, mine: { role: 'titular', response: null } });
      expect(asB.body.data).toMatchObject({ teamId: scenario.rivalTeamId, mine: { role: 'banca', response: null } });

      const answered = await respond(both, { response: 'voy', teamId: scenario.rivalTeamId });
      expect(answered.status).toBe(200);
      expect(answered.body.data.mine).toEqual({ role: 'banca', response: 'voy' });
      const rows = __storedCallups().filter((row) => row.userId === both.id);
      expect(rows.find((row) => row.teamId === scenario.rivalTeamId)?.response).toBe('voy');
      expect(rows.find((row) => row.teamId === scenario.proposerTeamId)?.response).toBeNull();
    });

    it('capitán de los dos equipos: guarda con teamId en el cuerpo, una convocatoria por vez', async () => {
      setRole(scenario.rivalTeamId, actors.rivalCaptain.id, 'jugador');
      setRole(scenario.rivalTeamId, both.id, 'capitan');
      setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
      setRole(scenario.proposerTeamId, both.id, 'capitan');
      const res = await put(both, { teamId: scenario.rivalTeamId, players: [titular(actors.rivalPlayer)] });
      expect(res.status).toBe(200);
      expect(res.body.data.players.map((p: { userId: string }) => p.userId)).toEqual([actors.rivalPlayer.id]);
      // La del otro equipo no se tocó.
      expect(__storedCallups().filter((row) => row.teamId === scenario.proposerTeamId)).toHaveLength(1);
    });
  });

  describe('PUT /api/matches/:matchId/callup', () => {
    it('capitán guarda: 200 con el Callup, filas creadas y locks en orden (membresía → partido)', async () => {
      const res = await put(actors.proposer, { players: [titular(actors.proposer), banca(actors.proposerPlayer)] });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        teamId: scenario.proposerTeamId,
        canEdit: true,
        closed: false,
        counts: { titulares: 1, banca: 1, voy: 0, noPuedo: 0, sinResponder: 2 },
        mine: { role: 'titular', response: null },
        notConvened: [],
      });
      expect(__storedCallups().map(({ teamId, userId, role }) => ({ teamId, userId, role }))).toEqual([
        { teamId: scenario.proposerTeamId, userId: actors.proposer.id, role: 'titular' },
        { teamId: scenario.proposerTeamId, userId: actors.proposerPlayer.id, role: 'banca' },
      ]);
      // Sin locks de Team: solo el partido (la capitanía se bloquea con un UPDATE no-op).
      expect(__rawLockLog()).toEqual(['match:share']);
      expect(__lockTimeoutSets()).toBe(1);
      expect(__transactionOptions()).toEqual([TX_OPTIONS]);
    });

    it('reemplaza la lista: quien sale pierde su fila, quien sigue conserva su respuesta y el rol puede cambiar', async () => {
      const third = await seedUser('tercero.a@fenix.app', 'Tercero A');
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: third.id });
      await saveTeamA();
      expect((await respond(actors.proposerPlayer, { response: 'voy' })).status).toBe(200);
      const answeredAt = __storedCallups().find((row) => row.userId === actors.proposerPlayer.id)?.respondedAt;

      const res = await put(actors.proposer, { players: [titular(actors.proposerPlayer), banca(third)] });
      expect(res.status).toBe(200);
      expect(res.body.data.players).toEqual([
        {
          userId: actors.proposerPlayer.id,
          name: 'Jugador A',
          isCaptain: false,
          role: 'titular',
          response: 'voy',
          respondedAt: NOW.toISOString(),
        },
        { userId: third.id, name: 'Tercero A', isCaptain: false, role: 'banca', response: null, respondedAt: null },
      ]);
      expect(res.body.data.mine).toBeNull();
      expect(res.body.data.notConvened).toEqual([{ userId: actors.proposer.id, name: 'Capitán A' }]);
      expect(__storedCallups().find((row) => row.userId === actors.proposerPlayer.id)?.respondedAt).toBe(answeredAt);
      expect(__storedCallups().some((row) => row.userId === actors.proposer.id)).toBe(false);
    });

    it('lista vacía → desconvoca a todos', async () => {
      await saveTeamA();
      const res = await put(actors.proposer, { players: [] });
      expect(res.status).toBe(200);
      expect(res.body.data.players).toEqual([]);
      expect(__storedCallups()).toEqual([]);
    });

    it('guardar la misma lista es idempotente (mismas filas, sin escrituras)', async () => {
      await saveTeamA();
      const before = JSON.stringify(__storedCallups());
      const deleteMany = jest.spyOn(mockPrisma.matchCallup, 'deleteMany');
      const updateMany = jest.spyOn(mockPrisma.matchCallup, 'updateMany');
      const createMany = jest.spyOn(mockPrisma.matchCallup, 'createMany');
      await saveTeamA();
      expect(JSON.stringify(__storedCallups())).toBe(before);
      expect(deleteMany).not.toHaveBeenCalled();
      expect(updateMany).not.toHaveBeenCalled();
      expect(createMany).not.toHaveBeenCalled();
    });

    it('la convocatoria de un equipo no toca la del otro', async () => {
      await saveTeamA();
      expect((await put(actors.rivalCaptain, { players: [titular(actors.rivalPlayer)] })).status).toBe(200);
      expect((await put(actors.rivalCaptain, { players: [] })).status).toBe(200);
      expect(__storedCallups().map((row) => row.teamId)).toEqual([scenario.proposerTeamId, scenario.proposerTeamId]);
    });

    it.each([['proposerPlayer'], ['rivalPlayer']] as const)('%s (jugador, no capitán) → 403 y no escribe', async (who) => {
      const res = await put(actors[who], { players: [titular(actors[who])] });
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ status: 'error', message: 'Solo el capitán del equipo puede armar la convocatoria' });
      expect(__storedCallups()).toEqual([]);
    });

    it('el capitán rival no edita la nuestra (teamId ajeno → 404); un tercero → 404', async () => {
      const rival = await put(actors.rivalCaptain, { teamId: scenario.proposerTeamId, players: [titular(actors.proposer)] });
      expect(rival.status).toBe(404);
      expect(rival.body).toEqual(NOT_FOUND);
      expect((await put(actors.outsider, { players: [] })).body).toEqual(NOT_FOUND);
      expect((await put(actors.proposer, { players: [] }, 'no-existe')).body).toEqual(NOT_FOUND);
      expect(__storedCallups()).toEqual([]);
    });

    it('el dueño del partido que ya no es capitán → 403; el capitán nuevo sí guarda', async () => {
      setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
      setRole(scenario.proposerTeamId, actors.proposerPlayer.id, 'capitan');
      expect((await put(actors.proposer, { players: [] })).status).toBe(403);
      expect((await put(actors.proposerPlayer, { players: [titular(actors.proposer)] })).status).toBe(200);
    });

    it('alguien que no es miembro ACTUAL del equipo (rival, tercero o inexistente) → 422 NOT_A_MEMBER sin escribir', async () => {
      await saveTeamA();
      for (const stranger of [actors.rivalPlayer.id, actors.outsider.id, 'no-existe']) {
        const res = await put(actors.proposer, { players: [titular(actors.proposer), { userId: stranger, role: 'banca' }] });
        expect(res.status).toBe(422);
        expect(res.body.errors).toEqual([
          { field: 'players', code: 'NOT_A_MEMBER', message: 'Solo puedes convocar a miembros actuales del equipo' },
        ]);
      }
      expect(__storedCallups()).toHaveLength(2);
    });

    it('validación del cuerpo → 400 con el detalle, sin escribir', async () => {
      const res = await put(actors.proposer, { players: [titular(actors.proposer), titular(actors.proposer)], extra: true });
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Datos de convocatoria inválidos');
      expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual(['extra', 'players[1].userId']);
      expect((await put(actors.proposer, [])).status).toBe(400);
      expect(__storedCallups()).toEqual([]);
    });

    it.each([
      ['rechazado', undefined],
      ['cancelado', undefined],
      ['confirmado', new Date(NOW.getTime())],
      ['confirmado', new Date(NOW.getTime() - 3 * HOUR)],
      ['propuesto', new Date(NOW.getTime() - 1)],
    ] as const)('partido %s (inicio %p) → 409 CALLUP_CLOSED sin escribir', async (status, startAt) => {
      setStatus(status, startAt);
      const res = await put(actors.proposer, { players: [titular(actors.proposer)] });
      expect(res.status).toBe(409);
      expect(res.body.errors).toEqual([
        { field: 'match', code: 'CALLUP_CLOSED', message: 'La convocatoria de este partido ya está cerrada' },
      ]);
      expect(__storedCallups()).toEqual([]);
    });

    it('partido propuesto y sin empezar → se puede convocar', async () => {
      setStatus('propuesto');
      expect((await put(actors.proposer, { players: [titular(actors.proposer)] })).status).toBe(200);
    });

    describe('re-verificación DENTRO de la transacción', () => {
      it('dejé de ser capitán entre el pre-chequeo y el lock → 403 sin escribir', async () => {
        jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async () => {
          setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
          return { count: 0 };
        });
        const res = await put(actors.proposer, { players: [titular(actors.proposer)] });
        expect(res.status).toBe(403);
        expect(__storedCallups()).toEqual([]);
        expect(__rawLockLog()).toEqual([]);
      });

      it('me quitaron del equipo entre el pre-chequeo y el lock → 404', async () => {
        jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async () => {
          await mockPrisma.teamMember.deleteMany({ where: { teamId: scenario.proposerTeamId, userId: actors.proposer.id } });
          return { count: 0 };
        });
        const res = await put(actors.proposer, { players: [titular(actors.proposerPlayer)] });
        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_FOUND);
        expect(__storedCallups()).toEqual([]);
      });

      it('el partido se canceló mientras esperaba el lock → 409 con el estado VIGENTE', async () => {
        const realQueryRaw = mockPrisma.$queryRaw.bind(mockPrisma);
        jest.spyOn(mockPrisma, '$queryRaw').mockImplementation(async (query) => {
          setStatus('cancelado');
          return realQueryRaw(query);
        });
        const res = await put(actors.proposer, { players: [titular(actors.proposer)] });
        expect(res.status).toBe(409);
        expect(res.body.errors[0].code).toBe('CALLUP_CLOSED');
        expect(__storedCallups()).toEqual([]);
      });

      it('el instante se toma DESPUÉS del lock: si el partido empezó durante la espera → 409', async () => {
        const start = storedMatch().startAt;
        const realQueryRaw = mockPrisma.$queryRaw.bind(mockPrisma);
        jest.spyOn(mockPrisma, '$queryRaw').mockImplementation(async (query) => {
          jest.spyOn(clock, 'now').mockReturnValue(new Date(start.getTime()));
          return realQueryRaw(query);
        });
        const res = await put(actors.proposer, { players: [titular(actors.proposer)] });
        expect(res.status).toBe(409);
        expect(__storedCallups()).toEqual([]);
      });

      it('el partido desapareció bajo el lock → 404', async () => {
        jest.spyOn(mockPrisma, '$queryRaw').mockResolvedValue([]);
        expect((await put(actors.proposer, { players: [] })).body).toEqual(NOT_FOUND);
      });

      it('la FK rechaza a quien dejó de ser miembro en el medio (P2003) → 422, no 500', async () => {
        const fk = Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' });
        jest.spyOn(mockPrisma.matchCallup, 'createMany').mockRejectedValue(fk);
        const res = await put(actors.proposer, { players: [titular(actors.proposerPlayer)] });
        expect(res.status).toBe(422);
        expect(res.body.errors[0].code).toBe('NOT_A_MEMBER');
      });

      it('cualquier otro error de la base se propaga (500 genérico, sin detalles)', async () => {
        jest.spyOn(mockPrisma.matchCallup, 'createMany').mockRejectedValue(new Error('boom'));
        const res = await put(actors.proposer, { players: [titular(actors.proposerPlayer)] });
        expect(res.status).toBe(500);
        expect(res.body.message).toBe('Internal server error');
      });
    });

    describe('MATCH_CALLUP al guardar', () => {
      it('partido confirmado: avisa a cada recién convocado, nunca al capitán que guarda', async () => {
        await saveTeamA();
        expect(__storedNotifications()).toEqual([
          expect.objectContaining({
            userId: actors.proposerPlayer.id,
            type: 'MATCH_CALLUP',
            category: 'partidos',
            actorId: actors.proposer.id,
            matchId,
            teamId: null,
            postId: null,
            commentId: null,
          }),
        ]);
      });

      it('volver a guardar la misma lista no repite avisos; agregar a alguien avisa solo al nuevo', async () => {
        const third = await seedUser('tercero.a@fenix.app', 'Tercero A');
        __seedTeamMember({ teamId: scenario.proposerTeamId, userId: third.id });
        await saveTeamA();
        await saveTeamA();
        expect(callupNotifications()).toHaveLength(1);
        // Cambiar el rol tampoco avisa.
        await put(actors.proposer, { players: [banca(actors.proposer), titular(actors.proposerPlayer), banca(third)] });
        expect(callupNotifications()).toEqual([
          { userId: actors.proposerPlayer.id, type: 'MATCH_CALLUP', actorId: actors.proposer.id },
          { userId: third.id, type: 'MATCH_CALLUP', actorId: actors.proposer.id },
        ]);
      });

      it('sacar y volver a convocar a alguien es una convocatoria nueva (avisa otra vez)', async () => {
        await saveTeamA();
        await put(actors.proposer, { players: [titular(actors.proposer)] });
        await saveTeamA();
        expect(callupNotifications().map((n) => n.userId)).toEqual([actors.proposerPlayer.id, actors.proposerPlayer.id]);
      });

      it('partido propuesto: guardar NO avisa (lo hace aceptar)', async () => {
        setStatus('propuesto');
        await saveTeamA();
        expect(__storedNotifications()).toEqual([]);
      });
    });

    it(`rate limit: ${CALLUP_WRITE_RATE_LIMIT} escrituras por minuto y por usuario; otro usuario no se ve afectado`, async () => {
      for (let i = 0; i < CALLUP_WRITE_RATE_LIMIT; i += 1) {
        expect((await put(actors.proposer, { players: [] })).status).toBe(200);
      }
      const limited = await put(actors.proposer, { players: [] });
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ status: 'error', message: 'Vas muy rápido. Espera un minuto y vuelve a intentarlo.' });
      expect((await put(actors.rivalCaptain, { players: [] })).status).toBe(200);
      // Las lecturas tienen su propio límite.
      expect((await get(actors.proposer)).status).toBe(200);
    });
  });

  describe('POST /api/matches/:matchId/callup/response', () => {
    beforeEach(async () => {
      await saveTeamA();
    });

    it('convocado responde "voy": 200 con el Callup, respuesta y fecha guardadas; sin aviso', async () => {
      const res = await respond(actors.proposerPlayer, { response: 'voy' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        teamId: scenario.proposerTeamId,
        canEdit: false,
        counts: { titulares: 1, banca: 1, voy: 1, noPuedo: 0, sinResponder: 1 },
        mine: { role: 'banca', response: 'voy' },
        notConvened: null,
      });
      expect(__storedCallups().find((row) => row.userId === actors.proposerPlayer.id)).toMatchObject({
        response: 'voy',
        respondedAt: NOW,
      });
      expect(callupNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toEqual([]);
      // Locks en orden: mi membresía → el partido.
      expect(__rawLockLog().slice(-2)).toEqual(['member:share', 'match:share']);
    });

    it('"no_puedo" → MATCH_CALLUP_DECLINED al capitán (teamId null) y NO mueve a nadie a la banca', async () => {
      await put(actors.proposer, { players: [titular(actors.proposer), titular(actors.proposerPlayer)] });
      const res = await respond(actors.proposerPlayer, { response: 'no_puedo' });
      expect(res.status).toBe(200);
      expect(res.body.data.mine).toEqual({ role: 'titular', response: 'no_puedo' });
      expect(res.body.data.counts).toMatchObject({ titulares: 2, banca: 0, noPuedo: 1 });
      expect(__storedNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toEqual([
        expect.objectContaining({
          userId: actors.proposer.id,
          category: 'partidos',
          actorId: actors.proposerPlayer.id,
          matchId,
          teamId: null,
        }),
      ]);
    });

    it('idempotente: repetir la misma respuesta no cambia la fecha ni repite el aviso', async () => {
      await respond(actors.proposerPlayer, { response: 'no_puedo' });
      jest.spyOn(clock, 'now').mockReturnValue(new Date(NOW.getTime() + 60_000));
      const again = await respond(actors.proposerPlayer, { response: 'no_puedo' });
      expect(again.status).toBe(200);
      expect(again.body.data.mine).toEqual({ role: 'banca', response: 'no_puedo' });
      expect(__storedCallups().find((row) => row.userId === actors.proposerPlayer.id)?.respondedAt).toEqual(NOW);
      expect(callupNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toHaveLength(1);
    });

    it('se puede cambiar: voy → no_puedo avisa; no_puedo → voy no avisa; la fecha se actualiza', async () => {
      await respond(actors.proposerPlayer, { response: 'voy' });
      const later = new Date(NOW.getTime() + 60_000);
      jest.spyOn(clock, 'now').mockReturnValue(later);
      expect((await respond(actors.proposerPlayer, { response: 'no_puedo' })).body.data.mine.response).toBe('no_puedo');
      expect(__storedCallups().find((row) => row.userId === actors.proposerPlayer.id)?.respondedAt).toEqual(later);
      expect((await respond(actors.proposerPlayer, { response: 'voy' })).body.data.mine.response).toBe('voy');
      expect(callupNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toHaveLength(1);
    });

    it('el capitán que responde "no_puedo" por sí mismo no se avisa a sí mismo', async () => {
      const res = await respond(actors.proposer, { response: 'no_puedo' });
      expect(res.status).toBe(200);
      expect(callupNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toEqual([]);
    });

    it('el aviso va al capitán ACTUAL (tras una transferencia)', async () => {
      const third = await seedUser('tercero.a@fenix.app', 'Tercero A');
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: third.id, role: 'jugador' });
      setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
      setRole(scenario.proposerTeamId, third.id, 'capitan');
      await respond(actors.proposerPlayer, { response: 'no_puedo' });
      expect(callupNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED').map((n) => n.userId)).toEqual([third.id]);
    });

    it('miembro NO convocado → 403 NOT_CONVENED (también el capitán rival en su propio equipo)', async () => {
      await put(actors.proposer, { players: [titular(actors.proposer)] });
      for (const user of [actors.proposerPlayer, actors.rivalCaptain, actors.rivalPlayer]) {
        const res = await respond(user, { response: 'voy' });
        expect(res.status).toBe(403);
        expect(res.body.errors).toEqual([
          { field: 'response', code: 'NOT_CONVENED', message: 'No estás en la convocatoria de este partido' },
        ]);
      }
    });

    it('no se responde por el equipo rival (teamId ajeno → 404); tercero y partido inexistente → 404', async () => {
      const rival = await respond(actors.rivalPlayer, { response: 'voy', teamId: scenario.proposerTeamId });
      expect(rival.body).toEqual(NOT_FOUND);
      expect((await respond(actors.outsider, { response: 'voy' })).body).toEqual(NOT_FOUND);
      expect((await respond(actors.proposer, { response: 'voy' }, 'no-existe')).body).toEqual(NOT_FOUND);
      expect(__storedCallups().every((row) => row.response === null)).toBe(true);
    });

    it('ex miembro: al salir del equipo su convocatoria desaparece y recibe 404', async () => {
      await respond(actors.proposerPlayer, { response: 'voy' });
      const removed = await request(app)
        .delete(`/api/teams/${scenario.proposerTeamId}/members/${actors.proposerPlayer.id}`)
        .set('Authorization', bearer(actors.proposer));
      expect(removed.status).toBe(204);
      expect((await respond(actors.proposerPlayer, { response: 'no_puedo' })).body).toEqual(NOT_FOUND);
      expect((await get(actors.proposerPlayer)).body).toEqual(NOT_FOUND);
      const view = (await get(actors.proposer)).body.data;
      expect(view.players.map((p: { userId: string }) => p.userId)).toEqual([actors.proposer.id]);
      expect(view.counts).toEqual({ titulares: 1, banca: 0, voy: 0, noPuedo: 0, sinResponder: 1 });
      expect(view.notConvened).toEqual([]);
    });

    it('validación del cuerpo → 400', async () => {
      for (const body of [{}, { response: 'quizas' }, { response: 'voy', extra: 1 }, ['voy']]) {
        const res = await respond(actors.proposerPlayer, body);
        expect(res.status).toBe(400);
        expect(res.body.message).toBe('Respuesta de convocatoria inválida');
      }
    });

    it.each([
      ['rechazado', undefined],
      ['cancelado', undefined],
      ['confirmado', new Date(NOW.getTime())],
    ] as const)('partido %s (inicio %p) → 409 CALLUP_CLOSED sin escribir', async (status, startAt) => {
      setStatus(status, startAt);
      const res = await respond(actors.proposerPlayer, { response: 'voy' });
      expect(res.status).toBe(409);
      expect(res.body.errors[0].code).toBe('CALLUP_CLOSED');
      expect(__storedCallups().every((row) => row.response === null)).toBe(true);
    });

    it('partido propuesto → se puede responder (y "no_puedo" avisa al capitán)', async () => {
      setStatus('propuesto');
      expect((await respond(actors.proposerPlayer, { response: 'no_puedo' })).status).toBe(200);
      expect(callupNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toHaveLength(1);
    });

    describe('re-verificación DENTRO de la transacción', () => {
      it('me quitaron del equipo mientras respondía → 404 sin escribir', async () => {
        const realQueryRaw = mockPrisma.$queryRaw.bind(mockPrisma);
        jest.spyOn(mockPrisma, '$queryRaw').mockImplementationOnce(async (query) => {
          setRole(scenario.proposerTeamId, actors.proposerPlayer.id, 'jugador');
          await realQueryRaw(query);
          return [];
        });
        const res = await respond(actors.proposerPlayer, { response: 'voy' });
        expect(res.body).toEqual(NOT_FOUND);
        expect(__storedCallups().every((row) => row.response === null)).toBe(true);
      });

      it('el partido se canceló mientras esperaba el lock → 409', async () => {
        const realQueryRaw = mockPrisma.$queryRaw.bind(mockPrisma);
        jest.spyOn(mockPrisma, '$queryRaw').mockImplementation(async (query) => {
          const rows = await realQueryRaw(query);
          setStatus('cancelado');
          return rows;
        });
        // La primera llamada (membresía) todavía ve el partido abierto; la segunda ya lo ve cancelado.
        const res = await respond(actors.proposerPlayer, { response: 'voy' });
        expect(res.status).toBe(409);
        expect(__storedCallups().every((row) => row.response === null)).toBe(true);
      });

      it('el capitán me sacó de la lista entre el pre-chequeo y la escritura → 403 NOT_CONVENED', async () => {
        jest.spyOn(mockPrisma.matchCallup, 'updateMany').mockImplementationOnce(async () => {
          await mockPrisma.matchCallup.deleteMany({ where: { matchId, userId: actors.proposerPlayer.id } });
          return { count: 0 };
        });
        const res = await respond(actors.proposerPlayer, { response: 'no_puedo' });
        expect(res.status).toBe(403);
        expect(res.body.errors[0].code).toBe('NOT_CONVENED');
        expect(callupNotifications().filter((n) => n.type === 'MATCH_CALLUP_DECLINED')).toEqual([]);
      });
    });
  });

  describe('MATCH_CALLUP al aceptar el partido (convocatoria armada con el partido propuesto)', () => {
    const accept = (user: TestUser): request.Test =>
      request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', bearer(user));

    beforeEach(() => {
      setStatus('propuesto');
    });

    it('avisa a todos los convocados de los dos equipos; nunca a quien acepta ni al capitán que se convocó', async () => {
      await saveTeamA();
      await put(actors.rivalCaptain, { players: [titular(actors.rivalCaptain), banca(actors.rivalPlayer)] });
      expect(__storedNotifications()).toEqual([]);

      const res = await accept(actors.rivalCaptain);
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('confirmado');
      expect(callupNotifications()).toEqual([
        { userId: actors.proposerPlayer.id, type: 'MATCH_CALLUP', actorId: actors.proposer.id },
        { userId: actors.rivalPlayer.id, type: 'MATCH_CALLUP', actorId: actors.rivalCaptain.id },
      ]);
      expect(__storedNotifications().filter((n) => n.type === 'MATCH_CALLUP').every((n) => n.teamId === null && n.matchId === matchId)).toBe(true);
      // El aviso de aceptación sigue saliendo como antes.
      expect(__storedNotifications().filter((n) => n.type === 'CHALLENGE_ACCEPTED')).toHaveLength(1);
      // Sin locks nuevos en aceptar: los mismos de siempre (los dos equipos, FOR SHARE).
      expect(__rawLockLog().filter((lock) => lock !== 'match:share')).toEqual(['team:share']);
    });

    it('después de aceptar, volver a guardar la misma lista no duplica; un jugador nuevo sí recibe el suyo', async () => {
      const third = await seedUser('tercero.a@fenix.app', 'Tercero A');
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: third.id });
      await saveTeamA();
      await accept(actors.rivalCaptain);
      await saveTeamA();
      expect(callupNotifications()).toHaveLength(1);
      await put(actors.proposer, { players: [titular(actors.proposer), banca(actors.proposerPlayer), banca(third)] });
      expect(callupNotifications().map((n) => n.userId)).toEqual([actors.proposerPlayer.id, third.id]);
    });

    it('sin convocatorias → aceptar no crea avisos de convocatoria; rechazar tampoco', async () => {
      expect((await accept(actors.rivalCaptain)).status).toBe(200);
      expect(callupNotifications()).toEqual([]);

      const other = seedSidedMatch(scenario, actors.proposer.id, { status: 'propuesto' }).id;
      __seedCallup({ matchId: other, teamId: scenario.proposerTeamId, userId: actors.proposerPlayer.id, role: 'titular' });
      const rejected = await request(app).post(`/api/matches/${other}/reject`).set('Authorization', bearer(actors.rivalCaptain));
      expect(rejected.status).toBe(200);
      expect(callupNotifications()).toEqual([]);
    });

    it('equipo sin capitán → el aviso sale sin actor; convocado en los dos equipos → uno solo', async () => {
      const both = await seedUser('doble@fenix.app', 'Doble Camiseta');
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: both.id });
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: both.id });
      __seedCallup({ matchId, teamId: scenario.proposerTeamId, userId: both.id, role: 'titular' });
      __seedCallup({ matchId, teamId: scenario.rivalTeamId, userId: both.id, role: 'banca' });
      const notifications = await import('../../../src/modules/callups/notifications');
      await mockPrisma.teamMember.deleteMany({ where: { teamId: scenario.proposerTeamId, role: 'capitan' } });
      const created = await notifications.notifyCallupsOnAccept(mockPrisma as never, matchId, actors.rivalCaptain.id);
      expect(created).toBe(1);
      expect(callupNotifications()).toEqual([{ userId: both.id, type: 'MATCH_CALLUP', actorId: null }]);
    });
  });
});
