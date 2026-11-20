import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  prisma,
  resetDatabase,
  type IntUser,
} from './helpers/db';

/**
 * SCRUM-94 (AC-1, AC-2, AC-4) contra Postgres REAL: con el `select` real de
 * Prisma (que el mock ignora), el detalle de cancha devuelve owner { id, nombre }
 * y el JSON serializado no contiene el email ni el hash del dueño. El dueño
 * sigue pudiendo editar; un tercero no.
 */
describeIntegration('Canchas sin email del dueño (SCRUM-94, Postgres real)', () => {
  let owner: IntUser;
  let stranger: IntUser;
  let venueId: string;

  function expectNoOwnerSecrets(rawBody: string): void {
    expect(rawBody).not.toContain(owner.email);
    expect(rawBody).not.toContain('"email"');
    expect(rawBody).not.toContain('passwordHash');
    expect(rawBody).not.toContain('not-a-real-hash');
  }

  beforeEach(async () => {
    await resetDatabase();
    // nombre distinto del email (createUser usa el email como nombre) para que el
    // chequeo "el texto no contiene el email" sea significativo.
    const ownerRow = await prisma.user.create({
      data: { email: 'dueno-pii@int.fenix.test', passwordHash: 'not-a-real-hash', nombre: 'Dueño Cancha' },
    });
    owner = { id: ownerRow.id, email: ownerRow.email };
    stranger = await createUser('tercero-pii@int.fenix.test');
    const venue = await prisma.venue.create({
      data: { name: 'Cancha PII', sports: ['futbol'], address: 'Calle Int 123', city: 'Santiago', ownerId: owner.id },
    });
    venueId = venue.id;
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  it('GET /api/venues/:id por un tercero → owner { id, nombre }, sin email ni hash', async () => {
    const res = await request(createIntegrationApp()).get(`/api/venues/${venueId}`).set('Authorization', bearerFor(stranger));

    expect(res.status).toBe(200);
    expect(res.body.data.owner).toEqual({ id: owner.id, nombre: 'Dueño Cancha' });
    expectNoOwnerSecrets(res.text);
  });

  it('GET /api/venues (listado) → sin datos del dueño', async () => {
    const res = await request(createIntegrationApp()).get('/api/venues').set('Authorization', bearerFor(stranger));

    expect(res.status).toBe(200);
    expect(res.body.data.venues).toHaveLength(1);
    expect(res.body.data.venues[0]).not.toHaveProperty('owner');
    expectNoOwnerSecrets(res.text);
  });

  it('AC-2: PATCH del dueño → 200 sin email; PATCH de un tercero → 403', async () => {
    const app = createIntegrationApp();
    const ok = await request(app)
      .patch(`/api/venues/${venueId}`)
      .set('Authorization', bearerFor(owner))
      .send({ name: 'Renombrada' });
    expect(ok.status).toBe(200);
    expect(ok.body.data.owner).toEqual({ id: owner.id, nombre: 'Dueño Cancha' });
    expectNoOwnerSecrets(ok.text);

    const denied = await request(app)
      .patch(`/api/venues/${venueId}`)
      .set('Authorization', bearerFor(stranger))
      .send({ name: 'Intruso' });
    expect(denied.status).toBe(403);
  });
});
