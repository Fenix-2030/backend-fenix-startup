import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __resetMockPrisma, __seedTeam, __seedTeamMember } from '../../helpers/prismaMock';
import { findRivals, type RivalsPage } from '../../../src/modules/teams/rivalsRepository';
import { REPEATED_QUERY_PARAM_ERROR, UNKNOWN_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

jest.mock('../../../src/modules/teams/rivalsRepository', () => {
  const actual = jest.requireActual('../../../src/modules/teams/rivalsRepository');
  return { ...actual, findRivals: jest.fn() };
});

const findRivalsMock = findRivals as jest.MockedFunction<typeof findRivals>;
const EMPTY_PAGE: RivalsPage = { rows: [], total: 0, teamHasComunas: true };
const MESSAGE = 'Parámetros de búsqueda inválidos';

/**
 * SCRUM-97: GET /api/teams y GET /api/teams/:id/rivals rechazan query params
 * desconocidos o repetidos (mismo envelope/field que venues, SCRUM-92) sin
 * romper los params válidos.
 */
describe('teams — query params desconocidos o repetidos (SCRUM-97)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    findRivalsMock.mockReset();
    findRivalsMock.mockResolvedValue(EMPTY_PAGE);
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo Capitán');
    __seedTeam({ id: 'team-1', name: 'Equipo 1', sport: 'futbol' });
    __seedTeamMember({ teamId: 'team-1', userId: me.id, role: 'capitan' });
    __seedTeam({ id: 'team-old', name: 'Archivado', sport: 'futbol', archived: true });
    __seedTeamMember({ teamId: 'team-old', userId: me.id, role: 'capitan' });
  });

  const endpoints = [
    { name: 'GET /api/teams', path: '/api/teams', repeatable: ['includeArchived'] },
    { name: 'GET /api/teams/:id/rivals', path: '/api/teams/team-1/rivals', repeatable: ['q', 'limit', 'offset'] },
  ];

  describe.each(endpoints)('$name', ({ path, repeatable }) => {
    const get = (qs: string): request.Test => request(app).get(`${path}?${qs}`).set('Authorization', bearer(me));

    it('?foo=1 → 400 con errors[{field:"foo"}] y el envelope de venues', async () => {
      const res = await get('foo=1');

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: MESSAGE,
        errors: [{ field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR }],
      });
      expect(findRivalsMock).not.toHaveBeenCalled();
    });

    it.each([
      { query: 'foo=1&bar=2', fields: ['foo', 'bar'] },
      { query: 'Limit=5', fields: ['Limit'] },
      { query: 'foo', fields: ['foo'] },
      { query: 'foo[bar]=1', fields: ['foo'] },
      { query: 'sport=futbol', fields: ['sport'] },
    ])('desconocido ($query) → 400', async ({ query, fields }) => {
      const res = await get(query);

      expect(res.status).toBe(400);
      expect((res.body.errors as { field: string }[]).map((e) => e.field)).toEqual(fields);
    });

    it.each(repeatable)('param repetido o anidado "%s" → 400 en su field', async (param) => {
      for (const qs of [`${param}=1&${param}=2`, `${param}[]=1`]) {
        const res = await get(qs);

        expect(res.status).toBe(400);
        expect(res.body.errors).toEqual([{ field: param, message: REPEATED_QUERY_PARAM_ERROR }]);
      }
    });

    it('sin sesión → 401 aunque haya params desconocidos', async () => {
      const res = await request(app).get(`${path}?foo=1`);

      expect(res.status).toBe(401);
    });
  });

  describe('params válidos siguen funcionando', () => {
    it('GET /api/teams sin query y con includeArchived (true / valor raro)', async () => {
      const plain = await request(app).get('/api/teams').set('Authorization', bearer(me));
      const all = await request(app).get('/api/teams?includeArchived=true').set('Authorization', bearer(me));
      const odd = await request(app).get('/api/teams?includeArchived=banana').set('Authorization', bearer(me));

      expect(plain.status).toBe(200);
      expect(plain.body.data.teams.map((t: { id: string }) => t.id)).toEqual(['team-1']);
      expect(all.body.data.teams.map((t: { id: string }) => t.id).sort()).toEqual(['team-1', 'team-old']);
      expect(odd.status).toBe(200);
      expect(odd.body.data.teams).toHaveLength(1);
    });

    it('GET /api/teams/:id/rivals con q, limit y offset', async () => {
      const res = await request(app)
        .get('/api/teams/team-1/rivals?q=Pumas&limit=5&offset=10')
        .set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(findRivalsMock.mock.calls[0][0]).toMatchObject({ search: 'Pumas', limit: 5, offset: 10 });
    });

    it('rivals: un valor inválido de un param conocido sigue dando su error de campo', async () => {
      const res = await request(app).get('/api/teams/team-1/rivals?limit=0').set('Authorization', bearer(me));

      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([expect.objectContaining({ field: 'limit' })]);
    });
  });
});
