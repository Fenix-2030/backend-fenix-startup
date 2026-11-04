import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue } from '../../helpers/prismaMock';

/**
 * SCRUM-94 (AC-1, AC-4): ninguna respuesta de canchas expone el email ni el
 * hash de contraseña del dueño. Se verifica sobre el JSON SERIALIZADO (el
 * texto que viaja), no solo sobre el objeto: así un campo anidado o renombrado
 * que filtre el dato también hace fallar el test. El mock de Prisma ignora
 * `select` y devuelve el usuario completo (con email y passwordHash), por lo
 * que esto prueba que la serialización elige campos explícitamente.
 */
describe('SCRUM-94: las respuestas de canchas no exponen email ni passwordHash del dueño', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let stranger: TestUser;

  const OWNER_EMAIL = 'dueno.pii@fenix.app';

  function expectNoOwnerSecrets(rawBody: string): void {
    expect(rawBody).not.toContain(OWNER_EMAIL);
    expect(rawBody).not.toContain('"email"');
    expect(rawBody).not.toContain('passwordHash');
    expect(rawBody).not.toContain('mock-password-hash');
  }

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser(OWNER_EMAIL, 'Dueño Cancha');
    stranger = await seedUser('tercero@fenix.app', 'Tercero');
    __seedVenue({ id: 'venue-a', name: 'Cancha A', ownerId: owner.id, comunaId: 'nunoa' });
  });

  it('GET /api/venues/:id visto por un tercero → owner es solo { id, nombre }', async () => {
    const res = await request(app).get('/api/venues/venue-a').set('Authorization', bearer(stranger));

    expect(res.status).toBe(200);
    expect(res.body.data.owner).toEqual({ id: owner.id, nombre: 'Dueño Cancha' });
    expectNoOwnerSecrets(res.text);
  });

  it('GET /api/venues/:id visto por el propio dueño → tampoco trae email', async () => {
    const res = await request(app).get('/api/venues/venue-a').set('Authorization', bearer(owner));

    expect(res.status).toBe(200);
    expect(res.body.data.owner).toEqual({ id: owner.id, nombre: 'Dueño Cancha' });
    expectNoOwnerSecrets(res.text);
  });

  it('GET /api/venues (listado) → sin datos del dueño', async () => {
    const res = await request(app).get('/api/venues').set('Authorization', bearer(stranger));

    expect(res.status).toBe(200);
    expect(res.body.data.venues).toHaveLength(1);
    expect(res.body.data.venues[0]).not.toHaveProperty('owner');
    expectNoOwnerSecrets(res.text);
  });

  it('POST /api/venues → el detalle creado no trae email del dueño', async () => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send({ name: 'Nueva', sports: ['futbol'], address: 'Calle 123', city: 'Santiago', comunaId: 'nunoa' });

    expect(res.status).toBe(201);
    expect(res.body.data.owner).toEqual({ id: owner.id, nombre: 'Dueño Cancha' });
    expectNoOwnerSecrets(res.text);
  });

  it('PATCH /api/venues/:id → el detalle editado no trae email del dueño (AC-2: el dueño sigue editando)', async () => {
    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ name: 'Renombrada' });

    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe('Renombrada');
    expect(res.body.data.owner).toEqual({ id: owner.id, nombre: 'Dueño Cancha' });
    expectNoOwnerSecrets(res.text);
  });

  it('AC-2: un tercero sigue sin poder editar (403), la autorización no depende del email', async () => {
    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(stranger))
      .send({ name: 'Intruso' });

    expect(res.status).toBe(403);
  });
});
