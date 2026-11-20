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

  // SCRUM-102 (DECISIÓN del founder 2026-11-04): reemplaza al viejo "AC-05: PATCH { lat: null }
  // limpia lat (lng intacto)", que esperaba 200 dejando un par mixto (lat null, lng número).
  // Ahora el par RESULTANTE (body + estado actual) debe ser ambos números o ambos null.
  describe('SCRUM-102: par lat/lng resultante', () => {
    async function patch(body: Record<string, unknown>): Promise<request.Response> {
      return request(app).patch('/api/venues/venue-a').set('Authorization', bearer(owner)).send(body);
    }

    function seedCoords(lat: number | null, lng: number | null): void {
      __seedVenue({ id: 'venue-a', name: 'Cancha Los Robles', sports: ['futbol'], lat, lng, ownerId: owner.id });
    }

    it.each([
      { desc: '{ lat: null } sobre par completo', start: [-33.4, -70.6], body: { lat: null } },
      { desc: '{ lng: null } sobre par completo', start: [-33.4, -70.6], body: { lng: null } },
      { desc: '{ lat: -33.5 } sobre cancha sin coordenadas', start: [null, null], body: { lat: -33.5 } },
      { desc: '{ lng: -70.7 } sobre cancha sin coordenadas', start: [null, null], body: { lng: -70.7 } },
      { desc: '{ lat: null, lng: -70.7 } explícito', start: [-33.4, -70.6], body: { lat: null, lng: -70.7 } },
    ])('AC-1/AC-3: par resultante mixto $desc → 400 latLng y la cancha no cambia', async ({ start, body }) => {
      seedCoords(start[0], start[1]);

      const res = await patch(body);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Datos de cancha inválidos',
        errors: [{ field: 'latLng', message: 'lat y lng deben enviarse juntos o ninguno' }],
      });
      const stored = __storedVenueById('venue-a');
      expect([stored?.lat, stored?.lng]).toEqual(start);
    });

    it.each([
      { desc: 'par nuevo completo', start: [-33.4, -70.6], body: { lat: -33.5, lng: -70.7 }, end: [-33.5, -70.7] },
      { desc: 'limpiar ambos', start: [-33.4, -70.6], body: { lat: null, lng: null }, end: [null, null] },
      { desc: 'solo lat (lng actual completa el par)', start: [-33.4, -70.6], body: { lat: -33.5 }, end: [-33.5, -70.6] },
      { desc: 'solo lng (lat actual completa el par)', start: [-33.4, -70.6], body: { lng: -70.7 }, end: [-33.4, -70.7] },
      { desc: 'par completo sobre cancha sin coordenadas', start: [null, null], body: { lat: -33.5, lng: -70.7 }, end: [-33.5, -70.7] },
      { desc: 'limpiar ambos ya vacíos (idempotente)', start: [null, null], body: { lat: null, lng: null }, end: [null, null] },
    ])('AC-2/AC-3: par resultante consistente ($desc) → 200 y persiste', async ({ start, body, end }) => {
      seedCoords(start[0], start[1]);

      const res = await patch(body);

      expect(res.status).toBe(200);
      expect([res.body.data.lat, res.body.data.lng]).toEqual(end);
      const stored = __storedVenueById('venue-a');
      expect([stored?.lat, stored?.lng]).toEqual(end);
    });

    it('AC-4: PATCH que no toca lat/lng sobre un par legado mixto → 200 (no bloquea otros campos)', async () => {
      seedCoords(-33.4, null);

      const res = await patch({ name: 'Renombrada' });

      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Renombrada');
      expect([res.body.data.lat, res.body.data.lng]).toEqual([-33.4, null]);
    });

    it('AC-4: sobre un par legado mixto, completar el par → 200; mantenerlo mixto → 400', async () => {
      seedCoords(-33.4, null);

      expect((await patch({ lat: -33.5 })).status).toBe(400);
      const fixed = await patch({ lng: -70.6 });
      expect(fixed.status).toBe(200);
      expect([fixed.body.data.lat, fixed.body.data.lng]).toEqual([-33.4, -70.6]);
    });

    it('la escritura condiciona sobre el par leído (sin TOCTOU)', async () => {
      seedCoords(-33.4, -70.6);
      const spy = jest.spyOn(prisma.venue, 'updateMany');

      const res = await patch({ lat: -33.5 });

      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'venue-a', ownerId: owner.id, archived: false, lat: -33.4, lng: -70.6 },
        }),
      );
      spy.mockRestore();
    });

    it('carrera: otro PATCH limpia el par entre la lectura y la escritura → se reevalúa y 400 (nunca par mixto)', async () => {
      seedCoords(-33.4, -70.6);
      const original = prisma.venue.updateMany.bind(prisma.venue);
      const spy = jest.spyOn(prisma.venue, 'updateMany').mockImplementationOnce(async (args) => {
        await prisma.venue.update({ where: { id: 'venue-a' }, data: { lat: null, lng: null } });
        return original(args);
      });

      const res = await patch({ lat: -33.5 });

      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'latLng', message: 'lat y lng deben enviarse juntos o ninguno' }]);
      const stored = __storedVenueById('venue-a');
      expect([stored?.lat, stored?.lng]).toEqual([null, null]);
      spy.mockRestore();
    });

    it('carrera: otro PATCH cambia el par a otro completo → se reevalúa sobre el estado nuevo y 200', async () => {
      seedCoords(-33.4, -70.6);
      const original = prisma.venue.updateMany.bind(prisma.venue);
      const spy = jest.spyOn(prisma.venue, 'updateMany').mockImplementationOnce(async (args) => {
        await prisma.venue.update({ where: { id: 'venue-a' }, data: { lat: -10, lng: -60 } });
        return original(args);
      });

      const res = await patch({ lat: -33.5 });

      expect(res.status).toBe(200);
      expect([res.body.data.lat, res.body.data.lng]).toEqual([-33.5, -60]);
      spy.mockRestore();
    });

    it('carrera: el par cambia dos veces seguidas → 409 "La cancha cambió, intenta de nuevo" sin escribir', async () => {
      seedCoords(-33.4, -70.6);
      const original = prisma.venue.updateMany.bind(prisma.venue);
      let n = 0;
      const spy = jest.spyOn(prisma.venue, 'updateMany').mockImplementation(async (args) => {
        n += 1;
        await prisma.venue.update({ where: { id: 'venue-a' }, data: { lat: -10 - n, lng: -60 } });
        return original(args);
      });

      const res = await patch({ lat: -33.5 });

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('La cancha cambió, intenta de nuevo');
      expect(spy).toHaveBeenCalledTimes(2);
      expect(__storedVenueById('venue-a')?.lat).toBe(-12);
      spy.mockRestore();
    });

    it('carrera: la cancha se archiva entre la lectura y la escritura (PATCH de coordenadas) → 409 archivada', async () => {
      seedCoords(-33.4, -70.6);
      const original = prisma.venue.updateMany.bind(prisma.venue);
      const spy = jest.spyOn(prisma.venue, 'updateMany').mockImplementationOnce(async (args) => {
        await prisma.venue.update({ where: { id: 'venue-a' }, data: { archived: true } });
        return original(args);
      });

      const res = await patch({ lat: -33.5, lng: -70.7 });

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('La cancha está archivada');
      expect(__storedVenueById('venue-a')?.lat).toBe(-33.4);
      spy.mockRestore();
    });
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

  it('SCRUM-33: el detalle devuelto no carga datos de la cuenta del dueño más allá de id y nombre (SCRUM-94: sin email)', async () => {
    seedVenue();
    const spy = jest.spyOn(prisma.user, 'findUnique');

    const res = await request(app)
      .patch('/api/venues/venue-a')
      .set('Authorization', bearer(owner))
      .send({ name: 'Otro Nombre' });

    expect(res.status).toBe(200);
    expect(res.body.data.owner).toEqual({ id: owner.id, nombre: 'Dueño Cancha' });
    expect(spy).toHaveBeenLastCalledWith({
      where: { id: owner.id },
      select: { id: true, nombre: true },
    });
    spy.mockRestore();
  });
});
