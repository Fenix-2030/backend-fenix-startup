import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  freezeMatchesClock,
  proposalBody,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __storedMatches,
  __storedNotifications,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';

/**
 * SCRUM-195 · los flujos de partidos emiten su notificación dentro de la
 * transacción del evento. El rollback real se prueba en
 * tests/integration/notifications.int.test.ts (el mock no hace rollback).
 */
describe('Partidos → notificaciones (SCRUM-195)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    freezeMatchesClock();
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('proponer → UNA notificación CHALLENGE_RECEIVED al capitán rival (no al que propone)', async () => {
    const created = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));

    expect(__storedNotifications()).toEqual([
      expect.objectContaining({
        userId: actors.rivalCaptain.id,
        type: 'CHALLENGE_RECEIVED',
        category: 'partidos',
        actorId: actors.proposer.id,
        matchId: created.id,
        teamId: scenario.proposerTeamId,
        postId: null,
        commentId: null,
        readAt: null,
        actorCount: 1,
      }),
    ]);
  });

  it('rival sin capitán → la propuesta se crea igual y no hay notificación', async () => {
    await mockPrisma.teamMember.deleteMany({ where: { teamId: scenario.rivalTeamId, role: 'capitan' } });
    await createMatchViaApi(app, actors.proposer, proposalBody(scenario));
    expect(__storedNotifications()).toEqual([]);
  });

  it.each([
    ['accept', 'CHALLENGE_ACCEPTED'],
    ['reject', 'CHALLENGE_DECLINED'],
  ] as const)('%s → %s a quien propuso, con el rival como actor', async (action, type) => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const res = await request(app).post(`/api/matches/${match.id}/${action}`).set('Authorization', bearer(actors.rivalCaptain));

    expect(res.status).toBe(200);
    expect(__storedNotifications()).toEqual([
      expect.objectContaining({
        userId: actors.proposer.id,
        type,
        category: 'partidos',
        actorId: actors.rivalCaptain.id,
        matchId: match.id,
        teamId: scenario.rivalTeamId,
      }),
    ]);
  });

  it('una respuesta rechazada (403 / 409) no notifica', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);
    const forbidden = await request(app).post(`/api/matches/${match.id}/accept`).set('Authorization', bearer(actors.proposer));
    expect(forbidden.status).toBe(403);
    await request(app).post(`/api/matches/${match.id}/accept`).set('Authorization', bearer(actors.rivalCaptain));
    const again = await request(app).post(`/api/matches/${match.id}/reject`).set('Authorization', bearer(actors.rivalCaptain));
    expect(again.status).toBe(409);
    expect(__storedNotifications()).toHaveLength(1);
  });

  it('si la notificación falla, el error sale de la transacción (500; en Postgres hace rollback)', async () => {
    jest.spyOn(mockPrisma.notification, 'create').mockRejectedValue(new Error('boom') as never);
    const res = await request(app).post('/api/matches').set('Authorization', bearer(actors.proposer)).send(proposalBody(scenario));
    expect(res.status).toBe(500);
    expect(__storedMatches()).toHaveLength(1); // el mock no hace rollback; ver integración
  });
});
