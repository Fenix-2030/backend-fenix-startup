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
 * SCRUM-102 contra PostgreSQL REAL: PATCH /api/venues/:id valida el par
 * lat/lng RESULTANTE (body + estado actual) y la escritura condiciona sobre el
 * par leído, así que dos PATCH concurrentes nunca dejan un par mixto (AC-6).
 */
describeIntegration('PATCH /api/venues/:id par lat/lng resultante (SCRUM-102, Postgres real)', () => {
  const app = createIntegrationApp();
  let owner: IntUser;

  beforeAll(async () => {
    await resetDatabase();
    owner = await createUser('owner-latlng@int.fenix.test');
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  async function createVenue(lat: number | null, lng: number | null): Promise<string> {
    const venue = await prisma.venue.create({
      data: { name: 'Cancha Par', sports: ['futbol'], address: 'Calle Int 1', city: 'Santiago', lat, lng, ownerId: owner.id },
    });
    return venue.id;
  }

  function patch(id: string, body: Record<string, unknown>): request.Test {
    return request(app).patch(`/api/venues/${id}`).set('Authorization', bearerFor(owner)).send(body);
  }

  async function pairOf(id: string): Promise<[number | null, number | null]> {
    const row = await prisma.venue.findUniqueOrThrow({ where: { id }, select: { lat: true, lng: true } });
    return [row.lat, row.lng];
  }

  it('AC-1: { lat: null } sobre par completo → 400 latLng y la fila no cambia', async () => {
    const id = await createVenue(-33.4, -70.6);
    const res = await patch(id, { lat: null });
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'latLng', message: 'lat y lng deben enviarse juntos o ninguno' }]);
    expect(await pairOf(id)).toEqual([-33.4, -70.6]);
  });

  it('AC-2/AC-3: solo lat con lng actual → 200; sobre cancha sin coordenadas → 400; limpiar ambos → 200', async () => {
    const id = await createVenue(-33.4, -70.6);
    expect((await patch(id, { lat: -33.5 })).status).toBe(200);
    expect(await pairOf(id)).toEqual([-33.5, -70.6]);
    expect((await patch(id, { lat: null, lng: null })).status).toBe(200);
    expect(await pairOf(id)).toEqual([null, null]);
    expect((await patch(id, { lat: -33.5 })).status).toBe(400);
    expect(await pairOf(id)).toEqual([null, null]);
  });

  it('AC-6: PATCH concurrentes { lat: null, lng: null } y { lat: -33.5 } nunca dejan un par mixto', async () => {
    for (let round = 0; round < 15; round += 1) {
      const id = await createVenue(-33.4, -70.6);
      const [clear, one] = await Promise.all([patch(id, { lat: null, lng: null }), patch(id, { lat: -33.5 })]);

      expect(clear.status).toBe(200);
      expect([200, 400, 409]).toContain(one.status);
      const [lat, lng] = await pairOf(id);
      expect(lat === null).toBe(lng === null);
      // El clear siempre termina escribiendo (su par resultante es consistente con cualquier
      // estado); si { lat: -33.5 } fue después, se reevaluó sobre null/null → 400.
      expect([lat, lng]).toEqual([null, null]);
    }
  });
});
