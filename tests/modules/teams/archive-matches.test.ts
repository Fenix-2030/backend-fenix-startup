import request from 'supertest';
import { TX_MAX_WAIT_MS, TX_TIMEOUT_MS } from '../../../src/config/transactions';
import {
  bearer,
  createTestApp,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
} from '../../helpers/matchesTestUtils';
import {
  __rawLockLog,
  __resetMockPrisma,
  __seedTeam,
  __seedTeamMember,
  __storedMatchById,
  __storedTeamById,
  __lockTimeoutSets,
  __transactionOptions,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';
import { TEAM_HAS_UPCOMING_MATCHES_MESSAGE } from '../../../src/modules/teams/service';
import { SERVICE_BUSY_MESSAGE } from '../../../src/utils/prismaErrors';

const UPCOMING_MESSAGE = TEAM_HAS_UPCOMING_MATCHES_MESSAGE;
const PAST_START = new Date('2020-01-15T18:00:00.000Z');

/** SCRUM-43: archivar un equipo y su efecto sobre los partidos (mock de Prisma). */
describe('DELETE /api/teams/:teamId — partidos del equipo (SCRUM-43)', () => {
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

  function archiveA(): request.Test {
    return request(app).delete(`/api/teams/${scenario.proposerTeamId}`).set('Authorization', bearer(actors.proposer));
  }

  describe('409 con confirmado futuro', () => {
    it.each([
      ['proponente', false],
      ['rival', true],
    ])('equipo como %s de un confirmado futuro → 409 y NO cambia nada', async (_side, asRival) => {
      // A como rival: partido propuesto por un tercer equipo C contra A.
      const teamC = __seedTeam({ name: 'Los Cóndores', sport: 'futbol' });
      __seedTeamMember({ teamId: teamC.id, userId: actors.outsider.id, role: 'capitan' });
      const confirmed = asRival
        ? seedSidedMatch(scenario, actors.outsider.id, {
            status: 'confirmado',
            proposerTeamId: teamC.id,
            rivalTeamId: scenario.proposerTeamId,
          })
        : seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado' });
      const pending = seedSidedMatch(scenario, actors.proposer.id);

      const res = await archiveA();

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: UPCOMING_MESSAGE });
      expect(__storedTeamById(scenario.proposerTeamId)?.archived).toBe(false);
      expect(__storedMatchById(confirmed.id)?.status).toBe('confirmado');
      // Rollback: la propuesta pendiente NO se canceló.
      expect(__storedMatchById(pending.id)?.status).toBe('propuesto');
    });
  });

  it('cancela TODOS los propuestos del equipo (enviados y recibidos, cualquier fecha) y archiva', async () => {
    const teamC = __seedTeam({ name: 'Los Cóndores', sport: 'futbol' });
    __seedTeamMember({ teamId: teamC.id, userId: actors.outsider.id, role: 'capitan' });
    const sent = seedSidedMatch(scenario, actors.proposer.id);
    const sentPast = seedSidedMatch(scenario, actors.proposer.id, { startAt: PAST_START });
    const received = seedSidedMatch(scenario, actors.outsider.id, {
      proposerTeamId: teamC.id,
      rivalTeamId: scenario.proposerTeamId,
    });
    // Ajeno al equipo A: B vs C sigue propuesto.
    const foreign = seedSidedMatch(scenario, actors.outsider.id, {
      proposerTeamId: teamC.id,
      rivalTeamId: scenario.rivalTeamId,
    });

    const res = await archiveA();

    expect(res.status).toBe(204);
    expect(__storedTeamById(scenario.proposerTeamId)?.archived).toBe(true);
    expect(__storedMatchById(sent.id)?.status).toBe('cancelado');
    expect(__storedMatchById(sentPast.id)?.status).toBe('cancelado');
    expect(__storedMatchById(received.id)?.status).toBe('cancelado');
    expect(__storedMatchById(foreign.id)?.status).toBe('propuesto');
  });

  it('confirmados PASADOS y terminales (rechazado/cancelado) no se tocan', async () => {
    const pastConfirmed = seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado', startAt: PAST_START });
    const rejected = seedSidedMatch(scenario, actors.proposer.id, { status: 'rechazado' });
    const cancelled = seedSidedMatch(scenario, actors.proposer.id, { status: 'cancelado' });

    const res = await archiveA();

    expect(res.status).toBe(204);
    expect(__storedTeamById(scenario.proposerTeamId)?.archived).toBe(true);
    expect(__storedMatchById(pastConfirmed.id)?.status).toBe('confirmado');
    expect(__storedMatchById(rejected.id)?.status).toBe('rechazado');
    expect(__storedMatchById(cancelled.id)?.status).toBe('cancelado');
  });

  it('cancelación condicionada a status=propuesto y en el orden de locks documentado', async () => {
    seedSidedMatch(scenario, actors.proposer.id);
    const updateMany = jest.spyOn(mockPrisma.match, 'updateMany');

    await archiveA();

    expect(updateMany).toHaveBeenCalledWith({
      where: { status: 'propuesto', teams: { some: { teamId: scenario.proposerTeamId } } },
      data: { status: 'cancelado' },
    });
    // 1º lock exclusivo del equipo, después los partidos propuestos.
    expect(__rawLockLog()).toEqual(['team:update', 'matches:update']);
    expect(__transactionOptions()).toContainEqual({ maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS });
    // Cada transacción acota la espera de locks (review SCRUM-43).
    expect(__lockTimeoutSets()).toBe(__transactionOptions().length);
  });

  it('equipo archivado en carrera (detectado bajo lock) → 404 sin escribir', async () => {
    jest.spyOn(mockPrisma, '$queryRaw').mockResolvedValueOnce([{ id: scenario.proposerTeamId, archived: true }]);
    const updateMany = jest.spyOn(mockPrisma.match, 'updateMany');

    const res = await archiveA();

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Equipo no encontrado');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('equipo inexistente bajo lock → 404', async () => {
    jest.spyOn(mockPrisma, '$queryRaw').mockResolvedValueOnce([]);

    const res = await archiveA();

    expect(res.status).toBe(404);
  });

  it('capitán degradado en carrera (lock de membresía count=0) → 403 y no archiva', async () => {
    jest.spyOn(mockPrisma.teamMember, 'updateMany').mockResolvedValueOnce({ count: 0 });
    const pending = seedSidedMatch(scenario, actors.proposer.id);

    const res = await archiveA();

    expect(res.status).toBe(403);
    expect(__storedTeamById(scenario.proposerTeamId)?.archived).toBe(false);
    expect(__storedMatchById(pending.id)?.status).toBe('propuesto');
  });

  it('P2028 (timeout de la transacción) → 503 con mensaje de reintento', async () => {
    const busy = Object.assign(new Error('Transaction API error: timeout'), { code: 'P2028' });
    jest.spyOn(mockPrisma, '$transaction').mockRejectedValueOnce(busy);

    const res = await archiveA();

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
  });
});
