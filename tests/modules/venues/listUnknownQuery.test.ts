import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue } from '../../helpers/prismaMock';
import {
  REPEATED_QUERY_PARAM_ERROR,
  UNKNOWN_QUERY_PARAM_ERROR,
} from '../../../src/utils/queryParams';

/**
 * SCRUM-92: GET /api/venues rechaza query params desconocidos (AC-1) y
 * repetidos, sin romper los params válidos ni sus combinaciones (AC-2).
 */
describe('GET /api/venues — query params desconocidos o repetidos (SCRUM-92)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo Dueño');
    __seedVenue({
      id: 'venue-a',
      name: 'Cancha A',
      sports: ['futbol'],
      city: 'Córdoba',
      ownerId: me.id,
      createdAt: new Date('2026-10-20T10:00:00.000Z'),
    });
    __seedVenue({
      id: 'venue-b',
      name: 'Cancha B',
      sports: ['basquetbol'],
      city: 'Rosario',
      ownerId: me.id,
      createdAt: new Date('2026-10-20T11:00:00.000Z'),
    });
  });

  function get(query: string): request.Test {
    return request(app).get(`/api/venues?${query}`).set('Authorization', bearer(me));
  }

  it('AC-1: ?foo=1 → 400 con errors[{field:"foo"}] y el envelope de error de siempre', async () => {
    const res = await get('foo=1');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Parámetros de búsqueda inválidos',
      errors: [{ field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR }],
    });
  });

  it.each([
    { desc: 'desconocido junto a params válidos', query: 'sport=futbol&limit=5&foo=1', fields: ['foo'] },
    { desc: 'varios desconocidos', query: 'foo=1&bar=2', fields: ['foo', 'bar'] },
    { desc: 'typo de un param válido', query: 'sports=futbol', fields: ['sports'] },
    { desc: 'mayúsculas (match exacto)', query: 'Sport=futbol', fields: ['Sport'] },
    { desc: 'desconocido sin valor', query: 'foo', fields: ['foo'] },
    { desc: 'desconocido con forma anidada', query: 'foo[bar]=1', fields: ['foo'] },
    { desc: 'param de otro endpoint (ocupación)', query: 'from=2026-11-03', fields: ['from'] },
  ])('AC-1: 400 — $desc', async ({ query, fields }) => {
    const res = await get(query);

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
    expect((res.body.errors as { field: string }[]).map((e) => e.field)).toEqual(fields);
  });

  it.each([
    { param: 'sport', query: 'sport=futbol&sport=basquetbol' },
    { param: 'city', query: 'city=Cordoba&city=Rosario' },
    { param: 'limit', query: 'limit=5&limit=10' },
    { param: 'offset', query: 'offset=0&offset=1' },
    { param: 'comunaId', query: 'comunaId=nunoa&comunaId=providencia' },
    { param: 'forTeamId', query: 'forTeamId=team-1&forTeamId=team-2' },
    { param: 'includeArchived', query: 'includeArchived=true&includeArchived=true' },
    { param: 'sport', query: 'sport[]=futbol' },
    { param: 'city', query: 'city[x]=Cordoba' },
  ])('param repetido o anidado ($query) → 400 en field "$param"', async ({ param, query }) => {
    const res = await get(query);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: param, message: REPEATED_QUERY_PARAM_ERROR }]);
  });

  it('AC-2 (regresión): sin query sigue respondiendo 200', async () => {
    const res = await request(app).get('/api/venues').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['venue-b', 'venue-a']);
  });

  it.each([
    { query: 'sport=futbol', ids: ['venue-a'] },
    { query: 'city=Rosario', ids: ['venue-b'] },
    { query: 'city=', ids: ['venue-b', 'venue-a'] },
    { query: 'includeArchived=banana', ids: ['venue-b', 'venue-a'] },
    { query: 'sport=basquetbol&city=rosario&includeArchived=true&limit=5&offset=0', ids: ['venue-b'] },
    { query: 'limit=1&offset=1', ids: ['venue-a'] },
  ])('AC-2 (regresión): params válidos y combinaciones → 200 ($query)', async ({ query, ids }) => {
    const res = await get(query);

    expect(res.status).toBe(200);
    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual(ids);
  });

  it('AC-2: un valor inválido de un param conocido sigue dando su error de campo (sin regresión)', async () => {
    const res = await get('limit=0');

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'limit' })]);
  });

  it('sin sesión sigue siendo 401 aunque haya params desconocidos (auth antes que validación)', async () => {
    const res = await request(app).get('/api/venues?foo=1');

    expect(res.status).toBe(401);
  });
});
