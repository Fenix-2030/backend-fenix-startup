import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  proposalBody,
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
  __storedMatches,
  __storedMatchTeams,
  __storedTeamById,
  __storedTeamMembers,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';

type Action = 'accept' | 'reject';
const TARGET: Record<Action, string> = { accept: 'confirmado', reject: 'rechazado' };

/** Endurecimiento de partidos (SCRUM-42, match-path). */
describe('SCRUM-42: endurecimiento de partidos', () => {
  // SCRUM-93: startAt ≤ now + 365 d; las fechas fijas de 2030 requieren un reloj fijo.
  beforeEach(() => {
    freezeMatchesClock();
  });
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function respond(user: TestUser, matchId: string, action: Action): request.Test {
    return request(app).post(`/api/matches/${matchId}/${action}`).set('Authorization', bearer(user));
  }

  /** Cambia el rol de un miembro directamente en el store del mock. */
  function setRole(teamId: string, userId: string, role: string): void {
    const member = __storedTeamMembers().find((m) => m.teamId === teamId && m.userId === userId);
    if (!member) throw new Error('miembro inexistente en el mock');
    member.role = role;
  }

  describe('1. autoaceptación prohibida', () => {
    beforeEach(() => {
      // U (owner, capitán de A) pasa a ser también capitán de B (side rival).
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposer.id, role: 'capitan' });
    });

    it.each(['accept', 'reject'] as Action[])('el owner capitán de ambos no puede %s su propio partido → 403', async (action) => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const updateMany = jest.spyOn(mockPrisma.match, 'updateMany');

      const res = await respond(actors.proposer, match.id, action);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ status: 'error', message: 'Solo el capitán del equipo rival puede aceptar o rechazar' });
      expect(updateMany).not.toHaveBeenCalled();
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('viewer del owner capitán de ambos: canAccept=canReject=false, canCancel=true', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await request(app).get(`/api/matches/${match.id}`).set('Authorization', bearer(actors.proposer));

      expect(res.body.data.viewer).toEqual({
        isOwner: true,
        myTeamSide: 'rival',
        canAccept: false,
        canReject: false,
        canCancel: true,
      });
    });

    it('el otro capitán de B (no owner) sí puede aceptar', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await respond(actors.rivalCaptain, match.id, 'accept');

      expect(res.status).toBe(200);
    });
  });

  describe('3. re-chequeo de capitanía dentro de la escritura', () => {
    it.each(['accept', 'reject'] as Action[])('%s: degradado entre la lectura y el lock → 403 sin cambios', async (action) => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const original = mockPrisma.teamMember.updateMany.bind(mockPrisma.teamMember);
      jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async (args) => {
        setRole(scenario.rivalTeamId, actors.rivalCaptain.id, 'jugador'); // degradación concurrente
        return original(args);
      });

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Solo el capitán del equipo rival puede aceptar o rechazar');
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('el lock de capitanía es un UPDATE no-op condicionado a role=capitan sobre MI fila del rival', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const lock = jest.spyOn(mockPrisma.teamMember, 'updateMany');

      await respond(actors.rivalCaptain, match.id, 'accept');

      expect(lock).toHaveBeenCalledWith({
        where: { teamId: scenario.rivalTeamId, userId: actors.rivalCaptain.id, role: 'capitan' },
        data: { role: 'capitan' },
      });
    });

    it('updateMany sin escribir y el estado cambió (cancelado concurrente) → 409 no pendiente', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      jest.spyOn(mockPrisma.match, 'updateMany').mockImplementationOnce(async () => {
        const stored = __storedMatches().find((m) => m.id === match.id);
        if (stored) stored.status = 'cancelado';
        return { count: 0 };
      });

      const res = await respond(actors.rivalCaptain, match.id, 'accept');

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('El partido ya no está pendiente de respuesta');
    });

    it('updateMany sin escribir y el capitán fue degradado → 403', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      jest.spyOn(mockPrisma.match, 'updateMany').mockImplementationOnce(async () => {
        setRole(scenario.rivalTeamId, actors.rivalCaptain.id, 'jugador');
        return { count: 0 };
      });

      const res = await respond(actors.rivalCaptain, match.id, 'reject');

      expect(res.status).toBe(403);
    });

    it('updateMany sin escribir y el partido desapareció → 404', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      jest.spyOn(mockPrisma.match, 'updateMany').mockResolvedValueOnce({ count: 0 });
      const original = mockPrisma.match.findUnique.bind(mockPrisma.match);
      jest.spyOn(mockPrisma.match, 'findUnique').mockImplementationOnce(original).mockResolvedValueOnce(null);

      const res = await respond(actors.rivalCaptain, match.id, 'accept');

      expect(res.status).toBe(404);
    });

    it('create: si la capitanía del proponente se pierde antes del lock → 403 y sin filas', async () => {
      const original = mockPrisma.teamMember.updateMany.bind(mockPrisma.teamMember);
      jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async (args) => {
        setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
        return original(args);
      });

      const res = await request(app)
        .post('/api/matches')
        .set('Authorization', bearer(actors.proposer))
        .send(proposalBody(scenario));

      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Solo el capitán puede proponer partidos');
      expect(__storedMatches()).toHaveLength(0);
      expect(__storedMatchTeams()).toHaveLength(0);
    });

    it('create: verificación de capitanía (lock) y creación ocurren dentro de la MISMA $transaction', async () => {
      const events: string[] = [];
      const originalTx = mockPrisma.$transaction.bind(mockPrisma);
      const originalLock = mockPrisma.teamMember.updateMany.bind(mockPrisma.teamMember);
      const originalCreate = mockPrisma.match.create.bind(mockPrisma.match);
      jest.spyOn(mockPrisma, '$transaction').mockImplementation(async (fn) => {
        events.push('tx:begin');
        const out = await originalTx(fn);
        events.push('tx:commit');
        return out;
      });
      jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementation(async (args) => {
        events.push('lock');
        return originalLock(args);
      });
      jest.spyOn(mockPrisma.match, 'create').mockImplementation(async (args) => {
        events.push('create');
        return originalCreate(args);
      });

      await createMatchViaApi(app, actors.proposer, proposalBody(scenario));

      expect(events).toEqual(['tx:begin', 'lock', 'create', 'tx:commit']);
    });
  });

  describe('4. equipos archivados', () => {
    it.each([
      { desc: 'rival archivado', team: 'rivalTeamId', action: 'accept' },
      { desc: 'proponente archivado', team: 'proposerTeamId', action: 'accept' },
      { desc: 'rival archivado', team: 'rivalTeamId', action: 'reject' },
    ] as const)('$action con $desc → 409 "Uno de los equipos está archivado", sin cambios', async ({ team, action }) => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const stored = __storedTeamById(scenario[team]);
      if (stored) stored.archived = true;

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: 'Uno de los equipos está archivado' });
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('si además el partido ya no está propuesto, prima el 409 de estado', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado' });
      const stored = __storedTeamById(scenario.rivalTeamId);
      if (stored) stored.archived = true;

      const res = await respond(actors.rivalCaptain, match.id, 'accept');

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('El partido ya no está pendiente de respuesta');
    });
  });

  describe('5. el 200 refleja el estado escrito por ESA transición', () => {
    it.each(['accept', 'reject'] as Action[])('%s: escritura y relectura dentro de una $transaction', async (action) => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const tx = jest.spyOn(mockPrisma, '$transaction');

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(200);
      expect(tx).toHaveBeenCalledTimes(1);
      expect(res.body.data.status).toBe(TARGET[action]);
      expect(res.body.data.viewer).toMatchObject({ canAccept: false, canReject: false });
    });
  });
});
