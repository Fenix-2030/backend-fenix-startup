import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue, __storedVenueById, prisma } from '../../helpers/prismaMock';

describe('PATCH /api/venues/:venueId (SCRUM-16, AC-05)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let stranger: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
    stranger = await seedUser('otro@fenix.app', 'Otro Usuario');
  });

  function seedVenue(overrides: { lat?: number | null; lng?: number | null } = {}): void {
    __seedVenue({
      id: 'venue-a',
      name: 'Cancha Los Robles',
      sports: ['futbol'],
      city: 'Córdoba',
      lat: overrides.lat ?? -31.4,
      lng: overrides.lng ?? -64.18,
      ownerId: owner.id,
      createdAt: new Date('2026-10-20T10:00:00.000Z'),
      updatedAt: new Date('2026-10-20T10:00:00.000Z'),
    });
  }

  it('AC-05: owner edita campos parciales → 200 con cambios persistidos y updatedAt posterior', async () => {
    seedVenue();

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ name: 'Nuevo Nombre', city: 'Rosario' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.name).toBe('Nuevo Nombre');
    expect(res.body.data.city).toBe('Rosario');
    // Campos no enviados quedan intactos.
    expect(res.body.data.sports).toEqual(['futbol']);
    expect(res.body.data.address).toBe('Av. Siempre Viva 742');
    expect(res.body.data.lat).toBe(-31.4);
    expect(res.body.data.lng).toBe(-64.18);
    expect(new Date(res.body.data.updatedAt).getTime()).toBeGreaterThan(
      new Date('2026-10-20T10:00:00.000Z').getTime(),
    );
    const stored = __storedVenueById('venue-a');
    expect(stored?.name).toBe('Nuevo Nombre');
    expect(stored?.city).toBe('Rosario');
  });

  it('AC-05: PATCH { lat: null } limpia lat (lng intacto)', async () => {
    seedVenue();

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ lat: null });

    expect(res.status).toBe(200);
    expect(res.body.data.lat).toBeNull();
    expect(res.body.data.lng).toBe(-64.18);
    expect(__storedVenueById('venue-a')?.lat).toBeNull();
  });

  it('AC-05: PATCH { photos: [] } limpia las fotos', async () => {
    __seedVenue({
      id: 'venue-a',
      name: 'Con Fotos',
      ownerId: owner.id,
      photos: ['https://cdn.example.com/f1.jpg'],
    });

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ photos: [] });

    expect(res.status).toBe(200);
    expect(res.body.data.photos).toEqual([]);
  });

  it('AC-05: NO owner → 403 (autenticado)', async () => {
    seedVenue();

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(stranger))
      .send({ name: 'Robo de cancha' });

    expect(res.status).toBe(403);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Solo el dueño de la cancha puede realizar esta acción');
    expect(__storedVenueById('venue-a')?.name).toBe('Cancha Los Robles');
  });

  it('AC-05: body vacío {} → 400 con errors[]', async () => {
    seedVenue();

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Datos de cancha inválidos');
    expect(res.body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'body' }),
      ]),
    );
  });

  it('AC-05: cancha archivada (owner) → 409', async () => {
    __seedVenue({ id: 'venue-a', name: 'Archivada', ownerId: owner.id, archived: true });

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ name: 'Intento' });

    expect(res.status).toBe(409);
    expect(res.body.message).toBe('La cancha está archivada');
  });

  it('PATCH a cancha inexistente → 404', async () => {
    const res = await request(app)
      .patch('/api/venues/no-existe')
      .set('Authorization', bearer(owner))
      .send({ name: 'Intento' });

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Cancha no encontrada');
  });

  it('NO owner sobre cancha ARCHIVADA → 404 (sin leak de existencia)', async () => {
    __seedVenue({ id: 'venue-a', name: 'Archivada', ownerId: owner.id, archived: true });

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(stranger))
      .send({ name: 'Intento' });

    expect(res.status).toBe(404);
  });

  it('patch con campo inválido → 400 con errors[] y no persiste', async () => {
    seedVenue();

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ sports: ['tenis'] });

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'sports' })]),
    );
    expect(__storedVenueById('venue-a')?.sports).toEqual(['futbol']);
  });

  it('SCRUM-33: un DELETE que archiva la cancha entre la lectura y la escritura del PATCH → 409 y no se edita', async () => {
    seedVenue();
    // Simula la carrera: justo antes de la escritura condicional, otro request archiva la cancha.
    const original = prisma.venue.updateMany.bind(prisma.venue);
    const spy = jest.spyOn(prisma.venue, 'updateMany').mockImplementationOnce(async (args) => {
      await prisma.venue.update({ where: { id: 'venue-a' }, data: { archived: true } });
      return original(args);
    });

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ name: 'Editada en carrera' });

    expect(res.status).toBe(409);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'venue-a', ownerId: owner.id, archived: false } }),
    );
    expect(__storedVenueById('venue-a')?.name).toBe('Cancha Los Robles');
    spy.mockRestore();
  });

  it('SCRUM-33: el detalle devuelto no carga datos de la cuenta del dueño más allá de id, email y nombre', async () => {
    seedVenue();
    const spy = jest.spyOn(prisma.user, 'findUnique');

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ name: 'Otro Nombre' });

    expect(res.status).toBe(200);
    expect(res.body.data.owner).toEqual({ id: owner.id, email: 'owner@fenix.app', nombre: 'Dueño Cancha' });
    expect(spy).toHaveBeenLastCalledWith({
      where: { id: owner.id },
      select: { id: true, email: true, nombre: true },
    });
    spy.mockRestore();
  });
});
