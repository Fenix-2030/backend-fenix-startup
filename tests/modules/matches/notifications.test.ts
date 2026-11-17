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

/**
 * SCRUM-192 · cierre del partido → RESULT_PENDING / RESULT_DISPUTED /
 * RESULT_CONFIRMED al capitán ACTUAL del rival (nunca al que reporta), con
 * `teamId` null (la FK a "Team" tomaría un lock del equipo; ver service.ts).
 */
describe('Cierre del partido → notificaciones (SCRUM-192)', () => {
  const NOW = new Date('2029-10-20T12:00:00.000Z');
  const HOUR = 3600_000;
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;
  let matchId: string;

  beforeEach(async () => {
    freezeMatchesClock(NOW);
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
    matchId = seedSidedMatch(scenario, actors.proposer.id, {
      status: 'confirmado',
      startAt: new Date(NOW.getTime() - 3 * HOUR),
    }).id;
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  const put = (user: { id: string; email: string }, body: object): request.Test =>
    request(app).put(`/api/matches/${matchId}/result`).set('Authorization', bearer(user)).send(body);
  const sent = (): Array<{ userId: string; type: string; actorId: string | null }> =>
    __storedNotifications().map(({ userId, type, actorId }) => ({ userId, type, actorId }));
  const expectedRow = (userId: string, type: string, actorId: string): object =>
    expect.objectContaining({
      userId,
      type,
      category: 'partidos',
      actorId,
      matchId,
      teamId: null,
      postId: null,
      commentId: null,
    });

  it('primer reporte → RESULT_PENDING SOLO al capitán rival; una corrección antes de que reporte no lo repite', async () => {
    expect((await put(actors.proposer, { home: 2, away: 1 })).status).toBe(200);
    expect(__storedNotifications()).toEqual([expectedRow(actors.rivalCaptain.id, 'RESULT_PENDING', actors.proposer.id)]);
    expect((await put(actors.proposer, { home: 3, away: 1 })).status).toBe(200);
    expect(__storedNotifications()).toHaveLength(1);
  });

  it('reportes distintos → RESULT_DISPUTED al otro capitán (no al que reporta)', async () => {
    await put(actors.proposer, { home: 2, away: 1 });
    expect((await put(actors.rivalCaptain, { home: 1, away: 2 })).body.data.closure.status).toBe('DISPUTED');
    expect(sent()).toEqual([
      { userId: actors.rivalCaptain.id, type: 'RESULT_PENDING', actorId: actors.proposer.id },
      { userId: actors.proposer.id, type: 'RESULT_DISPUTED', actorId: actors.rivalCaptain.id },
    ]);
    expect(__storedNotifications()[1]).toEqual(expectedRow(actors.proposer.id, 'RESULT_DISPUTED', actors.rivalCaptain.id));
  });

  it('"no se jugó" contra un marcador también es disputa', async () => {
    await put(actors.proposer, { notPlayed: true });
    await put(actors.rivalCaptain, { home: 0, away: 0 });
    expect(sent().map((n) => n.type)).toEqual(['RESULT_PENDING', 'RESULT_DISPUTED']);
  });

  it('coinciden → RESULT_CONFIRMED al otro capitán; tras una disputa, quien corrige y cierra no se notifica', async () => {
    await put(actors.proposer, { home: 2, away: 1 });
    await put(actors.rivalCaptain, { home: 1, away: 1 });
    const closed = await put(actors.proposer, { home: 1, away: 1 });
    expect(closed.body.data.closure.status).toBe('PLAYED');
    expect(sent()).toEqual([
      { userId: actors.rivalCaptain.id, type: 'RESULT_PENDING', actorId: actors.proposer.id },
      { userId: actors.proposer.id, type: 'RESULT_DISPUTED', actorId: actors.rivalCaptain.id },
      { userId: actors.rivalCaptain.id, type: 'RESULT_CONFIRMED', actorId: actors.proposer.id },
    ]);
  });

  it('cierre como "no se jugó" → sin RESULT_CONFIRMED (no hay cartel ni marcador)', async () => {
    await put(actors.proposer, { notPlayed: true });
    expect((await put(actors.rivalCaptain, { notPlayed: true })).body.data.closure.status).toBe('NOT_PLAYED');
    expect(sent().map((n) => n.type)).toEqual(['RESULT_PENDING']);
  });

  it('va al capitán ACTUAL del rival (transferido después de proponer)', async () => {
    await mockPrisma.teamMember.updateMany({
      where: { teamId: scenario.rivalTeamId, userId: actors.rivalCaptain.id },
      data: { role: 'jugador' },
    });
    await mockPrisma.teamMember.updateMany({
      where: { teamId: scenario.rivalTeamId, userId: actors.rivalPlayer.id },
      data: { role: 'capitan' },
    });
    await put(actors.proposer, { home: 0, away: 0 });
    expect(sent()).toEqual([{ userId: actors.rivalPlayer.id, type: 'RESULT_PENDING', actorId: actors.proposer.id }]);
  });

  it('un reporte rechazado (no capitán → 403) no notifica', async () => {
    expect((await put(actors.rivalPlayer, { home: 1, away: 0 })).status).toBe(403);
    expect(__storedNotifications()).toHaveLength(0);
  });
});
