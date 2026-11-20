import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  proposalBody,
  seedLegacyMatch,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
  type TestUser,
  freezeMatchesClock,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __seedTeamMember,
  __storedMatchById,
  __storedTeamMembers,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';

type Action = 'accept' | 'reject';

const TARGET: Record<Action, string> = { accept: 'confirmado', reject: 'rechazado' };

describe('POST /api/matches/:id/accept|reject — respuesta del capitán rival (SCRUM-39, AC-08..AC-11)', () => {
  // SCRUM-93: startAt ≤ now + 365 d; las fechas fijas de 2030 requieren un reloj fijo.
  beforeEach(() => {
    freezeMatchesClock();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  function respond(user: TestUser, matchId: string, action: Action): request.Test {
    return request(app).post(`/api/matches/${matchId}/${action}`).set('Authorization', bearer(user));
  }

  it('AC-08: R (capitán de B) acepta un propuesto → 200 confirmado; un GET posterior lo confirma', async () => {
    const created = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));

    const res = await respond(actors.rivalCaptain, created.id as string, 'accept');

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.status).toBe('confirmado');
    expect(res.body.data.viewer).toEqual({
      isOwner: false,
      myTeamSide: 'rival',
      canAccept: false,
      canReject: false,
      // SCRUM-19: el capitán rival cancela un confirmado antes del inicio.
      canCancel: true,
    });

    const get = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(actors.proposer));
    expect(get.status).toBe(200);
    expect(get.body.data.status).toBe('confirmado');
    expect(get.body.data.viewer.canCancel).toBe(true);
  });

  it('AC-09: R rechaza → 200 rechazado (terminal)', async () => {
    const created = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));

    const res = await respond(actors.rivalCaptain, created.id as string, 'reject');

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('rechazado');
    expect(__storedMatchById(created.id as string)?.status).toBe('rechazado');
  });

  it.each(['accept', 'reject'] as Action[])(
    'AC-08/09 (%s): la transición usa updateMany condicionado a status=propuesto',
    async (action) => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const spy = jest.spyOn(mockPrisma.match, 'updateMany');
      const updateSpy = jest.spyOn(mockPrisma.match, 'update');

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      // SCRUM-42: capitanía del rival, no-owner y ningún equipo archivado DENTRO del where.
      expect(spy).toHaveBeenCalledWith({
        where: {
          id: match.id,
          status: 'propuesto',
          startAt: { gt: expect.any(Date) },
          ownerId: { not: actors.rivalCaptain.id },
          teams: {
            some: { side: 'rival', team: { members: { some: { userId: actors.rivalCaptain.id, role: 'capitan' } } } },
            none: { team: { archived: true } },
          },
        },
        data: { status: TARGET[action] },
      });
      expect(updateSpy).not.toHaveBeenCalled();
      spy.mockRestore();
      updateSpy.mockRestore();
    },
  );

  describe.each(['accept', 'reject'] as Action[])('AC-10: quién puede (%s)', (action) => {
    it('el owner (capitán del proponente) → 403 y sin cambios', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await respond(actors.proposer, match.id, action);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Solo el capitán del equipo rival puede aceptar o rechazar',
      });
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('un jugador (no capitán) de B → 403', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await respond(actors.rivalPlayer, match.id, action);

      expect(res.status).toBe(403);
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('un jugador de A → 403', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await respond(actors.proposerPlayer, match.id, action);

      expect(res.status).toBe(403);
    });

    it('un usuario sin relación → 404 plano', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await respond(actors.outsider, match.id, action);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: 'Partido no encontrado' });
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('partido inexistente → 404', async () => {
      const res = await respond(actors.rivalCaptain, 'match-inexistente', action);

      expect(res.status).toBe(404);
    });

    it('id malformado → 400', async () => {
      const res = await request(app)
        .post(`/api/matches/id%20malo!/${action}`)
        .set('Authorization', bearer(actors.rivalCaptain));

      expect(res.status).toBe(400);
      expect(res.body).toEqual({ status: 'error', message: 'El id del partido es inválido' });
    });

    it('el rival se identifica por side persistido: ser capitán del proponente nunca habilita responder', async () => {
      // R pasa a ser capitán también de A (proponente). Sigue pudiendo responder
      // por B (side rival), pero un capitán SOLO de A nunca puede.
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: actors.rivalCaptain.id, role: 'capitan' });
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const asProposerCaptain = await respond(actors.proposer, match.id, action);
      expect(asProposerCaptain.status).toBe(403);

      const asRivalCaptain = await respond(actors.rivalCaptain, match.id, action);
      expect(asRivalCaptain.status).toBe(200);
      expect(asRivalCaptain.body.data.status).toBe(TARGET[action]);
    });

    it('si cambia la capitanía de B, responde el capitán ACTUAL del equipo side=rival', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      // J pasa a ser capitán de B y R deja de serlo.
      for (const m of __storedTeamMembers()) {
        if (m.teamId === scenario.rivalTeamId) {
          m.role = m.userId === actors.rivalPlayer.id ? 'capitan' : 'jugador';
        }
      }

      const asFormer = await respond(actors.rivalCaptain, match.id, action);
      expect(asFormer.status).toBe(403);
      const asCurrent = await respond(actors.rivalPlayer, match.id, action);
      expect(asCurrent.status).toBe(200);
    });
  });

  describe.each(['accept', 'reject'] as Action[])('AC-11: estado (%s)', (action) => {
    it.each(['confirmado', 'rechazado', 'cancelado'])('sobre %s → 409 sin cambios', async (status) => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { status });

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: 'El partido ya no está pendiente de respuesta' });
      expect(__storedMatchById(match.id)?.status).toBe(status);
    });

    it('perder la carrera (updateMany count=0) → 409', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const spy = jest.spyOn(mockPrisma.match, 'updateMany').mockResolvedValueOnce({ count: 0 });

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('El partido ya no está pendiente de respuesta');
      spy.mockRestore();
    });

    it('partido legado (side NULL) → 409, incluso para el capitán de un equipo participante', async () => {
      const legacy = seedLegacyMatch(scenario, actors.proposer.id);

      const res = await respond(actors.rivalCaptain, legacy.id, action);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: 'El partido no tiene un equipo rival asignado' });
      expect(__storedMatchById(legacy.id)?.status).toBe('propuesto');
    });

    it('partido legado: un no participante sigue recibiendo 404 (sin leak)', async () => {
      const legacy = seedLegacyMatch(scenario, actors.proposer.id);

      const res = await respond(actors.outsider, legacy.id, action);

      expect(res.status).toBe(404);
    });
  });

  it('AC-11: aceptar dos veces → la segunda es 409', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const first = await respond(actors.rivalCaptain, match.id, 'accept');
    const second = await respond(actors.rivalCaptain, match.id, 'accept');
    const reject = await respond(actors.rivalCaptain, match.id, 'reject');

    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect(reject.status).toBe(409);
    expect(__storedMatchById(match.id)?.status).toBe('confirmado');
  });
});
