import request from 'supertest';
import { normalizeCity } from '../../../src/modules/venues/service';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue } from '../../helpers/prismaMock';

describe('normalizeCity (búsqueda case+accent insensitive)', () => {
  it('pliega acentos y minúsculas', () => {
    expect(normalizeCity('Córdoba')).toBe('cordoba');
    expect(normalizeCity('CÓRDOBA')).toBe('cordoba');
    expect(normalizeCity('Rosario')).toBe('rosario');
  });

  it('la ñ se pliega a n (leniente: quien tipea sin ñ encuentra "Peña")', () => {
    expect(normalizeCity('Peña')).toBe('pena');
  });
});

describe('GET /api/venues (SCRUM-16, AC-03)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;
  let other: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo Dueño');
    other = await seedUser('otro@fenix.app', 'Otro Dueño');
  });

  /** Fixture AC-03: A (futbol, Córdoba) · B (futbol, Rosario) · C (basquetbol, Córdoba) · D archivada (futbol, Córdoba, mía). */
  function seedFixture(): void {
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
      sports: ['futbol'],
      city: 'Rosario',
      ownerId: me.id,
      createdAt: new Date('2026-10-20T11:00:00.000Z'),
    });
    __seedVenue({
      id: 'venue-c',
      name: 'Cancha C',
      sports: ['basquetbol'],
      city: 'Córdoba',
      ownerId: me.id,
      createdAt: new Date('2026-10-20T12:00:00.000Z'),
    });
    __seedVenue({
      id: 'venue-d',
      name: 'Cancha D',
      sports: ['futbol'],
      city: 'Córdoba',
      ownerId: me.id,
      archived: true,
      createdAt: new Date('2026-10-20T13:00:00.000Z'),
    });
  }

  it('AC-03: lista sin filtros = [C, B, A] (createdAt desc, sin D) con total 3 y paginación default', async () => {
    seedFixture();

    const res = await request(app).get('/api/venues').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual([
      'venue-c',
      'venue-b',
      'venue-a',
    ]);
    expect(res.body.data.total).toBe(3);
    expect(res.body.data.limit).toBe(20);
    expect(res.body.data.offset).toBe(0);
  });

  it('AC-03: shape VenueSummary exacto en el listado', async () => {
    seedFixture();

    const res = await request(app).get('/api/venues').set('Authorization', bearer(me));

    expect(res.body.data.venues[0]).toEqual({
      id: 'venue-c',
      name: 'Cancha C',
      sports: ['basquetbol'],
      city: 'Córdoba',
      address: 'Av. Siempre Viva 742',
      photos: [],
      lat: null,
      lng: null,
      comuna: null,
      price: null, // SCRUM-222
      createdAt: '2026-10-20T12:00:00.000Z',
    });
    // Sin forTeamId la clave inTeamComunas se OMITE (SCRUM-47).
    expect(res.body.data.venues[0]).not.toHaveProperty('inTeamComunas');
  });

  it('AC-03: ?city=Cordoba filtra contains case-insensitive → solo A y C', async () => {
    seedFixture();

    const res = await request(app).get('/api/venues?city=Cordoba').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['venue-c', 'venue-a']);
    expect(res.body.data.total).toBe(2);
  });

  it('AC-03: ?sport=futbol filtra por token → A y B', async () => {
    seedFixture();

    const res = await request(app).get('/api/venues?sport=futbol').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['venue-b', 'venue-a']);
    expect(res.body.data.total).toBe(2);
  });

  it('AC-03: ?sport=futbol&city=Cordoba&includeArchived=true → A y D (solo archivadas PROPIAS)', async () => {
    seedFixture();

    const res = await request(app)
      .get('/api/venues?sport=futbol&city=Cordoba&includeArchived=true')
      .set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['venue-d', 'venue-a']);
    expect(res.body.data.total).toBe(2);
  });

  it('AC-03: ?limit=2 paginada → 2 elementos con total 3; ?offset=1 salta el primero', async () => {
    seedFixture();

    const limited = await request(app)
      .get('/api/venues?limit=2')
      .set('Authorization', bearer(me));

    expect(limited.status).toBe(200);
    expect(limited.body.data.venues.map((v: { id: string }) => v.id)).toEqual([
      'venue-c',
      'venue-b',
    ]);
    expect(limited.body.data.total).toBe(3);
    expect(limited.body.data.limit).toBe(2);

    const paged = await request(app)
      .get('/api/venues?limit=1&offset=1')
      .set('Authorization', bearer(me));

    expect(paged.status).toBe(200);
    expect(paged.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['venue-b']);
    expect(paged.body.data.total).toBe(3);
    expect(paged.body.data.offset).toBe(1);
  });

  it.each([
    { desc: 'limit=0', query: 'limit=0', field: 'limit' },
    { desc: 'limit=51', query: 'limit=51', field: 'limit' },
    { desc: 'limit no numérico', query: 'limit=abc', field: 'limit' },
    { desc: 'limit decimal', query: 'limit=2.5', field: 'limit' },
    { desc: 'limit negativo', query: 'limit=-1', field: 'limit' },
    { desc: 'offset no numérico', query: 'offset=abc', field: 'offset' },
    { desc: 'offset negativo', query: 'offset=-1', field: 'offset' },
    { desc: 'sport=tenis', query: 'sport=tenis', field: 'sport' },
  ])('AC-03: 400 con errors[] — $desc', async ({ query, field }) => {
    const res = await request(app).get(`/api/venues?${query}`).set('Authorization', bearer(me));

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field })]),
    );
  });

  it('includeArchived con valor inválido se trata como false (leniente, patrón teams)', async () => {
    seedFixture();

    const res = await request(app)
      .get('/api/venues?includeArchived=banana')
      .set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual([
      'venue-c',
      'venue-b',
      'venue-a',
    ]);
  });

  it('el listado es GLOBAL: incluye canchas activas de otros dueños pero NUNCA sus archivadas', async () => {
    seedFixture();
    __seedVenue({
      id: 'venue-e',
      name: 'Cancha Ajena',
      sports: ['otro'],
      city: 'Mendoza',
      ownerId: other.id,
    });
    __seedVenue({
      id: 'venue-f',
      name: 'Cancha Ajena Archivada',
      sports: ['otro'],
      city: 'Mendoza',
      ownerId: other.id,
      archived: true,
    });

    const res = await request(app)
      .get('/api/venues?includeArchived=true')
      .set('Authorization', bearer(me));

    const ids = res.body.data.venues.map((v: { id: string }) => v.id);
    expect(ids).toContain('venue-e');
    expect(ids).not.toContain('venue-f');
    // Activas de todos (A, B, C, E) + archivadas propias (D) = 5. La ajena archivada (F) no cuenta.
    expect(res.body.data.total).toBe(5);
  });

  it('usuario sin canchas recibe venues: [] con total 0', async () => {
    const res = await request(app).get('/api/venues').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ venues: [], total: 0, limit: 20, offset: 0 });
  });

  it('SCRUM-33: ?city combinado con limit/offset filtra ANTES de paginar (total = coincidencias, no filas)', async () => {
    seedFixture();

    const first = await request(app).get('/api/venues?city=Cordoba&limit=1').set('Authorization', bearer(me));
    const second = await request(app).get('/api/venues?city=Cordoba&limit=1&offset=1').set('Authorization', bearer(me));
    const beyond = await request(app).get('/api/venues?city=Cordoba&limit=1&offset=2').set('Authorization', bearer(me));

    expect(first.status).toBe(200);
    expect(first.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['venue-c']);
    expect(first.body.data.total).toBe(2);
    expect(second.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['venue-a']);
    expect(second.body.data.total).toBe(2);
    expect(beyond.body.data.venues).toEqual([]);
    expect(beyond.body.data.total).toBe(2);
  });

  it('SCRUM-33: ?city de más de 100 caracteres → 400 con error en city', async () => {
    const res = await request(app)
      .get(`/api/venues?city=${'a'.repeat(101)}`)
      .set('Authorization', bearer(me));

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'city', message: 'city admite hasta 100 caracteres' }]);
  });

  it('SCRUM-33: ?city de exactamente 100 caracteres se acepta (sin coincidencias)', async () => {
    seedFixture();

    const res = await request(app)
      .get(`/api/venues?city=${'a'.repeat(100)}`)
      .set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(0);
  });
});
