import request from 'supertest';
import {
  bearer,
  createTestApp,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
} from '../../helpers/matchesTestUtils';
import { __resetMockPrisma, __storedMatchById } from '../../helpers/prismaMock';

/**
 * AC-12 (SCRUM-39): no se edita un partido propuesto (se cancela y se vuelve a
 * proponer). `PATCH /api/matches/:id` ya no existe → 404 genérico; esto
 * invierte la autoconfirmación del owner de SCRUM-17 (AC-06).
 */
describe('PATCH /api/matches/:matchId eliminado (SCRUM-39, AC-12)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  it.each([
    { desc: 'autoconfirmación del owner', body: { status: 'confirmado' } },
    { desc: 'edición de horario', body: { startAt: '2030-02-01T18:00:00.000Z' } },
    { desc: 'cambio de deporte', body: { sport: 'basquetbol' } },
    { desc: 'body vacío', body: {} },
  ])('AC-12: $desc → 404 y el partido no cambia', async ({ body }) => {
    const match = seedSidedMatch(scenario, actors.proposer.id);
    const before = __storedMatchById(match.id);

    const res = await request(app)
      .patch(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.proposer))
      .send(body);

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Not found' });
    expect(__storedMatchById(match.id)).toEqual(before);
  });

  it('AC-12: el capitán rival tampoco puede usar PATCH (404)', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const res = await request(app)
      .patch(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.rivalCaptain))
      .send({ status: 'confirmado' });

    expect(res.status).toBe(404);
    expect(__storedMatchById(match.id)?.status).toBe('propuesto');
  });
});
