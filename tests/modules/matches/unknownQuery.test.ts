import request from 'supertest';
import {
  bearer,
  createTestApp,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
} from '../../helpers/matchesTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';
import { REPEATED_QUERY_PARAM_ERROR, UNKNOWN_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

/**
 * SCRUM-97: GET /api/matches rechaza query params desconocidos o repetidos
 * (mismo envelope/field que venues, SCRUM-92) sin romper los params válidos.
 */
describe('GET /api/matches — query params desconocidos o repetidos (SCRUM-97)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  const get = (qs: string): request.Test =>
    request(app).get(`/api/matches?${qs}`).set('Authorization', bearer(actors.proposer));

  it('?foo=1 → 400 con errors[{field:"foo"}] y el envelope de venues', async () => {
    const res = await get('foo=1');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Parámetros de búsqueda inválidos',
      errors: [{ field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR }],
    });
  });

  it.each([
    { query: 'scope=sent&foo=1', fields: ['foo'] },
    { query: 'foo=1&bar=2', fields: ['foo', 'bar'] },
    { query: 'Scope=sent', fields: ['Scope'] },
    { query: 'foo', fields: ['foo'] },
    { query: 'foo[bar]=1', fields: ['foo'] },
    { query: 'sport=futbol', fields: ['sport'] },
  ])('desconocido ($query) → 400', async ({ query, fields }) => {
    const res = await get(query);

    expect(res.status).toBe(400);
    expect((res.body.errors as { field: string }[]).map((e) => e.field)).toEqual(fields);
  });

  it.each([
    { param: 'scope', query: 'scope=sent&scope=received' },
    { param: 'status', query: 'status=propuesto&status=confirmado' },
    { param: 'limit', query: 'limit=5&limit=10' },
    { param: 'offset', query: 'offset=0&offset=1' },
    { param: 'scope', query: 'scope[]=sent' },
  ])('repetido o anidado ($query) → 400 en "$param"', async ({ param, query }) => {
    const res = await get(query);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: param, message: REPEATED_QUERY_PARAM_ERROR }]);
  });

  it('sin sesión → 401 aunque haya params desconocidos', async () => {
    const res = await request(app).get('/api/matches?foo=1');

    expect(res.status).toBe(401);
  });

  it('params válidos (incluidos los que manda el frontend) siguen dando 200', async () => {
    const m = seedSidedMatch(scenario, actors.proposer.id, { startAt: new Date('2030-02-01T18:00:00.000Z') });

    for (const qs of ['', 'scope=sent', 'scope=sent&status=propuesto&limit=20&offset=0', 'scope=received&status=propuesto&limit=1']) {
      const res = await get(qs);
      expect(res.status).toBe(200);
    }
    const res = await get('scope=sent&limit=20&offset=0');
    expect(res.body.data.matches.map((x: { id: string }) => x.id)).toEqual([m.id]);
  });

  it('un valor inválido de un param conocido sigue dando su error de campo', async () => {
    const res = await get('limit=0');

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'limit' })]);
  });
});
