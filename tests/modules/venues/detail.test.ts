import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue } from '../../helpers/prismaMock';

describe('GET /api/venues/:venueId (SCRUM-16, AC-04)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let stranger: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
    stranger = await seedUser('otro@fenix.app', 'Otro Usuario');
  });

  it('AC-04: detalle de cancha activa → 200 con owner {id,nombre} (SCRUM-94: sin email) y shape exacto', async () => {
    __seedVenue({
      id: 'venue-a',
      name: 'Cancha Los Robles',
      sports: ['futbol', 'basquetbol'],
      address: 'Av. Siempre Viva 742',
      city: 'Córdoba',
      lat: -31.4,
      lng: -64.18,
      photos: ['https://cdn.example.com/f1.jpg'],
      ownerId: owner.id,
      comunaId: 'nunoa',
      createdAt: new Date('2026-10-20T10:00:00.000Z'),
      updatedAt: new Date('2026-10-20T10:00:00.000Z'),
    });

    const res = await request(app).get('/api/venues/venue-a').set('Authorization', bearer(stranger));

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data).toEqual({
      id: 'venue-a',
      name: 'Cancha Los Robles',
      sports: ['futbol', 'basquetbol'],
      city: 'Córdoba',
      address: 'Av. Siempre Viva 742',
      photos: ['https://cdn.example.com/f1.jpg'],
      lat: -31.4,
      lng: -64.18,
      comuna: { id: 'nunoa', nombre: 'Ñuñoa' },
      price: null, // SCRUM-222
      archived: false,
      createdAt: '2026-10-20T10:00:00.000Z',
      updatedAt: '2026-10-20T10:00:00.000Z',
      owner: { id: owner.id, nombre: owner.nombre },
    });
  });

  it('SCRUM-47: cancha previa a la migración (sin comuna) → comuna: null', async () => {
    __seedVenue({ id: 'venue-legacy', name: 'Legada', ownerId: owner.id });

    const res = await request(app).get('/api/venues/venue-legacy').set('Authorization', bearer(stranger));

    expect(res.status).toBe(200);
    expect(res.body.data.comuna).toBeNull();
  });

  it('AC-04: id malformado → 400', async () => {
    const res = await request(app).get('/api/venues/bad%20id!').set('Authorization', bearer(owner));

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('El id de la cancha es inválido');
  });

  it('AC-04: cancha inexistente → 404 (sin leak)', async () => {
    const res = await request(app)
      .get('/api/venues/no-existe')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(404);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Cancha no encontrada');
  });

  it('AC-04: archivada pedida por NO owner → 404 (sin leak de existencia)', async () => {
    __seedVenue({ id: 'venue-a', name: 'Archivada', ownerId: owner.id, archived: true });

    const res = await request(app).get('/api/venues/venue-a').set('Authorization', bearer(stranger));

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Cancha no encontrada');
  });

  it('AC-04: archivada pedida por el owner → 200 con archived:true (la fila sigue)', async () => {
    __seedVenue({ id: 'venue-a', name: 'Archivada', ownerId: owner.id, archived: true });

    const res = await request(app).get('/api/venues/venue-a').set('Authorization', bearer(owner));

    expect(res.status).toBe(200);
    expect(res.body.data.archived).toBe(true);
    expect(res.body.data.owner.id).toBe(owner.id);
  });
});
