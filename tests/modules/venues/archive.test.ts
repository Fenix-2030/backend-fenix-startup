import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue, __storedVenueById } from '../../helpers/prismaMock';

describe('DELETE /api/venues/:venueId (SCRUM-16, AC-06 — soft-delete)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let stranger: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
    stranger = await seedUser('otro@fenix.app', 'Otro Usuario');
  });

  function seedVenue(): void {
    __seedVenue({
      id: 'venue-a',
      name: 'Cancha Los Robles',
      sports: ['futbol'],
      photos: ['https://cdn.example.com/f1.jpg'],
      ownerId: owner.id,
    });
  }

  it('AC-06: owner archiva → 204 sin body, la fila SIGUE en BD con archived:true (fotos conservadas)', async () => {
    seedVenue();

    const res = await request(app)
      .delete('/api/venues/venue-a')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(204);
    expect(res.body).toEqual({});

    const stored = __storedVenueById('venue-a');
    expect(stored).toBeDefined(); // prohibido hard-delete
    expect(stored?.archived).toBe(true);
    expect(stored?.photos).toEqual(['https://cdn.example.com/f1.jpg']);
  });

  it('AC-06: tras archivar, el listado no la incluye y el detalle del owner devuelve archived:true', async () => {
    seedVenue();

    await request(app).delete('/api/venues/venue-a').set('Authorization', bearer(owner));

    const list = await request(app).get('/api/venues').set('Authorization', bearer(owner));
    expect(list.body.data.venues).toEqual([]);
    expect(list.body.data.total).toBe(0);

    const detail = await request(app).get('/api/venues/venue-a').set('Authorization', bearer(owner));
    expect(detail.status).toBe(200);
    expect(detail.body.data.archived).toBe(true);

    const asStranger = await request(app)
      .get('/api/venues/venue-a')
      .set('Authorization', bearer(stranger));
    expect(asStranger.status).toBe(404);
  });

  it('AC-06: DELETE repetido → 204 (idempotente, sin error)', async () => {
    seedVenue();

    const first = await request(app)
      .delete('/api/venues/venue-a')
      .set('Authorization', bearer(owner));
    const second = await request(app)
      .delete('/api/venues/venue-a')
      .set('Authorization', bearer(owner));

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(__storedVenueById('venue-a')?.archived).toBe(true);
  });

  it('AC-06: NO owner → 403', async () => {
    seedVenue();

    const res = await request(app)
      .delete('/api/venues/venue-a')
      .set('Authorization', bearer(stranger));

    expect(res.status).toBe(403);
    expect(res.body.message).toBe('Solo el dueño de la cancha puede realizar esta acción');
    expect(__storedVenueById('venue-a')?.archived).toBe(false);
  });

  it('DELETE a cancha inexistente → 404', async () => {
    const res = await request(app)
      .delete('/api/venues/no-existe')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Cancha no encontrada');
  });

  it('NO owner sobre cancha ARCHIVADA → 404 (sin leak de existencia)', async () => {
    __seedVenue({ id: 'venue-a', name: 'Archivada', ownerId: owner.id, archived: true });

    const res = await request(app)
      .delete('/api/venues/venue-a')
      .set('Authorization', bearer(stranger));

    expect(res.status).toBe(404);
  });
});
