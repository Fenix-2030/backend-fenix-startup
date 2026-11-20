import request from 'supertest';
import { ApiError } from '../../../src/utils/httpError';
import { toVenueForTeamSummary, toVenueSummary } from '../../../src/modules/venues/serialization';
import { bearer, createTestApp, createVenueViaApi, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import {
  prisma,
  __resetMockPrisma,
  __seedVenue,
  __storedVenueById,
  __storedVenues,
} from '../../helpers/prismaMock';
import { COMUNA_REQUIRED_ERROR } from '../../../src/modules/venues/validation';
import { REPEATED_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

/**
 * SCRUM-47 (SCRUM-41 · C): comuna del catálogo en las canchas.
 * AC-C2: POST sin comunaId / inexistente / no-string → 400 sin crear fila.
 * PATCH acepta comunaId (mismas validaciones) y NO permite null.
 * AC-C4 (unit): filtro ?comunaId combinado con sport, limit/offset y total.
 */
const VALID_BODY = {
  name: 'Cancha Los Robles',
  sports: ['futbol'],
  address: 'Av. Grecia 1234',
  city: 'Santiago',
  comunaId: 'nunoa',
};

describe('POST /api/venues con comunaId (SCRUM-47, AC-C2)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
  });

  it('crea con la comuna y responde comuna {id, nombre}; se persiste comunaId', async () => {
    const venue = await createVenueViaApi(app, owner, VALID_BODY);

    expect(venue.comuna).toEqual({ id: 'nunoa', nombre: 'Ñuñoa' });
    expect(__storedVenueById(venue.id as string)?.comunaId).toBe('nunoa');
  });

  it.each([
    { desc: 'comunaId ausente', comunaId: undefined, message: COMUNA_REQUIRED_ERROR },
    { desc: 'comunaId null', comunaId: null, message: COMUNA_REQUIRED_ERROR },
    { desc: 'comunaId vacío', comunaId: '', message: COMUNA_REQUIRED_ERROR },
    { desc: 'comunaId inexistente (se refleja: forma de slug)', comunaId: 'atlantida', message: 'Comuna inválida: atlantida' },
    { desc: 'comunaId número', comunaId: 42, message: 'Comuna inválida' },
    { desc: 'comunaId array', comunaId: ['nunoa'], message: 'Comuna inválida' },
    { desc: 'comunaId con forma inválida (no se refleja)', comunaId: '<script>', message: 'Comuna inválida' },
    { desc: 'comunaId en mayúsculas (no se refleja)', comunaId: 'NUNOA', message: 'Comuna inválida' },
    // Mismo helper que SCRUM-45: se recorta a 64 y, como el recorte tiene forma de slug, se refleja.
    { desc: 'comunaId de 65 caracteres (se refleja recortado a 64)', comunaId: 'a'.repeat(65), message: `Comuna inválida: ${'a'.repeat(64)}` },
  ])('400 errors[{field:comunaId}] y NO se crea fila — $desc', async ({ comunaId, message }) => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send({ ...VALID_BODY, comunaId });

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Datos de cancha inválidos');
    expect(res.body.errors).toEqual([{ field: 'comunaId', message }]);
    expect(__storedVenues()).toHaveLength(0);
  });

  it('acumula el error de comunaId junto a los demás campos', async () => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send({ name: '', sports: ['futbol'], address: 'Calle 12345', city: 'Santiago' });

    expect(res.status).toBe(400);
    expect((res.body.errors as { field: string }[]).map((e) => e.field)).toEqual(['name', 'comunaId']);
  });
});

describe('PATCH /api/venues/:id con comunaId (SCRUM-47)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
    // Cancha previa a la migración: sin comuna.
    __seedVenue({ id: 'venue-legacy', name: 'Legada', ownerId: owner.id });
  });

  it('el dueño asigna comuna a una cancha legada → 200 con comuna; solo comunaId alcanza como patch', async () => {
    const res = await request(app)
      .patch('/api/venues/venue-legacy')
      .set('Authorization', bearer(owner))
      .send({ comunaId: 'san-miguel' });

    expect(res.status).toBe(200);
    expect(res.body.data.comuna).toEqual({ id: 'san-miguel', nombre: 'San Miguel' });
    expect(__storedVenueById('venue-legacy')?.comunaId).toBe('san-miguel');
  });

  it('cambia la comuna asignada', async () => {
    await request(app).patch('/api/venues/venue-legacy').set('Authorization', bearer(owner)).send({ comunaId: 'macul' });
    const res = await request(app)
      .patch('/api/venues/venue-legacy')
      .set('Authorization', bearer(owner))
      .send({ comunaId: 'nunoa' });

    expect(res.status).toBe(200);
    expect(res.body.data.comuna).toEqual({ id: 'nunoa', nombre: 'Ñuñoa' });
  });

  it.each([
    { desc: 'null (la comuna no se puede quitar)', comunaId: null, message: COMUNA_REQUIRED_ERROR },
    { desc: 'vacío', comunaId: '', message: COMUNA_REQUIRED_ERROR },
    { desc: 'no-string', comunaId: 7, message: 'Comuna inválida' },
    { desc: 'forma inválida', comunaId: 'Ñuñoa', message: 'Comuna inválida' },
  ])('400 sin tocar la fila — $desc', async ({ comunaId, message }) => {
    await request(app).patch('/api/venues/venue-legacy').set('Authorization', bearer(owner)).send({ comunaId: 'macul' });

    const res = await request(app)
      .patch('/api/venues/venue-legacy')
      .set('Authorization', bearer(owner))
      .send({ comunaId, name: 'Otro nombre' });

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Datos de cancha inválidos');
    expect(res.body.errors).toEqual([{ field: 'comunaId', message }]);
    const stored = __storedVenueById('venue-legacy');
    expect(stored?.comunaId).toBe('macul');
    expect(stored?.name).toBe('Legada');
  });

  it('inexistente en el catálogo → 400 "Comuna inválida: <id>" sin tocar la fila', async () => {
    const res = await request(app)
      .patch('/api/venues/venue-legacy')
      .set('Authorization', bearer(owner))
      .send({ comunaId: 'atlantida', name: 'Otro nombre' });

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'comunaId', message: 'Comuna inválida: atlantida' }]);
    expect(__storedVenueById('venue-legacy')).toMatchObject({ comunaId: null, name: 'Legada' });
  });

  it('un no-dueño sigue recibiendo 403 (la comuna no cambia la autorización)', async () => {
    const stranger = await seedUser('otro@fenix.app', 'Otro');
    const res = await request(app)
      .patch('/api/venues/venue-legacy')
      .set('Authorization', bearer(stranger))
      .send({ comunaId: 'nunoa' });

    expect(res.status).toBe(403);
    expect(__storedVenueById('venue-legacy')?.comunaId).toBeNull();
  });
});

describe('GET /api/venues?comunaId (SCRUM-47, AC-C4 unit)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo');
    const base = new Date('2026-10-20T10:00:00.000Z').getTime();
    const fixtures: { id: string; comunaId: string | null; sports: string[] }[] = [
      { id: 'n1', comunaId: 'nunoa', sports: ['futbol'] },
      { id: 'n2', comunaId: 'nunoa', sports: ['basquetbol'] },
      { id: 'n3', comunaId: 'nunoa', sports: ['futbol', 'otro'] },
      { id: 'n4', comunaId: 'nunoa', sports: ['futbol'] },
      { id: 'm1', comunaId: 'macul', sports: ['futbol'] },
      { id: 'l1', comunaId: null, sports: ['futbol'] },
    ];
    fixtures.forEach((f, i) =>
      __seedVenue({ ...f, name: f.id, ownerId: me.id, createdAt: new Date(base + i * 60_000) }),
    );
  });

  function ids(res: request.Response): string[] {
    return (res.body.data.venues as { id: string }[]).map((v) => v.id);
  }

  it('filtra por comuna (createdAt desc) y cada cancha trae su comuna', async () => {
    const res = await request(app).get('/api/venues?comunaId=nunoa').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(ids(res)).toEqual(['n4', 'n3', 'n2', 'n1']);
    expect(res.body.data.total).toBe(4);
    expect(res.body.data.venues[0].comuna).toEqual({ id: 'nunoa', nombre: 'Ñuñoa' });
    expect(res.body.data.venues[0]).not.toHaveProperty('inTeamComunas');
  });

  it('combina con sport + limit/offset; total cuenta el filtro completo', async () => {
    const res = await request(app)
      .get('/api/venues?comunaId=nunoa&sport=futbol&limit=2&offset=1')
      .set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(ids(res)).toEqual(['n3', 'n1']);
    expect(res.body.data).toMatchObject({ total: 3, limit: 2, offset: 1 });
  });

  it('comuna existente sin canchas → [] total 0', async () => {
    const res = await request(app).get('/api/venues?comunaId=la-reina').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ venues: [], total: 0, limit: 20, offset: 0 });
  });

  it.each([
    { desc: 'inexistente', query: 'comunaId=atlantida', message: 'Comuna inválida: atlantida' },
    { desc: 'vacío', query: 'comunaId=', message: 'Comuna inválida' },
    { desc: 'forma inválida', query: 'comunaId=%3Cscript%3E', message: 'Comuna inválida' },
    // SCRUM-92: el repetido lo rechaza el chequeo de forma (mismo status y field; mensaje de repetido).
    { desc: 'repetido (array)', query: 'comunaId=nunoa&comunaId=macul', message: REPEATED_QUERY_PARAM_ERROR },
  ])('400 Parámetros de búsqueda inválidos — $desc', async ({ query, message }) => {
    const res = await request(app).get(`/api/venues?${query}`).set('Authorization', bearer(me));

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
    expect(res.body.errors).toEqual([{ field: 'comunaId', message }]);
  });
});

describe('serialization de canchas con comuna (SCRUM-47)', () => {
  const ROW = {
    id: 'venue-1',
    name: 'X',
    sports: ['futbol'],
    address: 'Calle 12345',
    city: 'Santiago',
    lat: null,
    lng: null,
    photos: [],
    archived: false,
    ownerId: 'user-1',
    comunaId: 'nunoa',
    comuna: { id: 'nunoa', nombre: 'Ñuñoa' },
    pricePerHour: null,
    priceFormat: null,
    priceNote: null,
    createdAt: new Date('2026-10-20T10:00:00.000Z'),
    updatedAt: new Date('2026-10-20T10:00:00.000Z'),
  };

  it('sin comunaId → comuna null', () => {
    expect(toVenueSummary({ ...ROW, comunaId: null, comuna: null }).comuna).toBeNull();
  });

  it('comunaId sin la relación cargada → 500 defensivo (nunca null silencioso)', () => {
    let thrown: unknown;
    try {
      toVenueSummary({ ...ROW, comuna: null });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).status).toBe(500);
  });

  it('toVenueForTeamSummary suma inTeamComunas al VenueSummary', () => {
    expect(toVenueForTeamSummary(ROW, true)).toEqual({ ...toVenueSummary(ROW), inTeamComunas: true });
    expect(toVenueForTeamSummary(ROW, false).inTeamComunas).toBe(false);
  });
});

describe('prismaMock: venue.comunaId (SCRUM-47, fail-closed)', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('FK a comunas: create/update/seed con comuna inexistente → P2003', async () => {
    expect(() => __seedVenue({ name: 'X', ownerId: 'u', comunaId: 'atlantida' })).toThrow(/venues_comunaId_fkey/);
    await expect(
      prisma.venue.create({
        data: { name: 'X', sports: ['futbol'], address: 'Calle 12345', city: 'S', ownerId: 'u', comunaId: 'atlantida' },
      }),
    ).rejects.toMatchObject({ code: 'P2003' });
    const venue = __seedVenue({ name: 'Y', ownerId: 'u' });
    await expect(
      prisma.venue.update({ where: { id: venue.id }, data: { comunaId: 'atlantida' } }),
    ).rejects.toMatchObject({ code: 'P2003' });
    expect(__storedVenueById(venue.id)?.comunaId).toBeNull();
  });

  it('include no soportado lanza', async () => {
    const venue = __seedVenue({ name: 'Y', ownerId: 'u' });
    await expect(
      prisma.venue.findUnique({ where: { id: venue.id }, include: { owner: true } as never }),
    ).rejects.toThrow(/include de venue no soportado/);
  });
});
