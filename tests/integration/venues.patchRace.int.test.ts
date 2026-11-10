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
 * SCRUM-108 (match-path) contra PostgreSQL REAL: la escritura condicional del
 * PATCH /api/venues/:id (`updateMany` con `archived: false`, SCRUM-33) no edita
 * una cancha que un DELETE archivó entre la lectura y la escritura.
 *
 * Técnica determinista, sin sleeps: un spy sobre `prisma.venue.updateMany`
 * archiva la cancha con una escritura REAL (`prisma.venue.update`) justo antes
 * de delegar en la implementación real. Así el DELETE "cae" entre el
 * `findOwned` del servicio y su `updateMany`, y la condición la evalúa Postgres.
 */
const VENUE_ARCHIVED_MESSAGE = 'La cancha está archivada';

describeIntegration('PATCH /api/venues/:id escritura condicional ante un DELETE concurrente (SCRUM-108, Postgres real)', () => {
  const app = createIntegrationApp();
  let owner: IntUser;

  beforeAll(async () => {
    await resetDatabase();
    owner = await createUser('owner-patchrace@int.fenix.test');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
  });

  async function createVenue(): Promise<string> {
    const venue = await prisma.venue.create({
      data: { name: 'Original', sports: ['futbol'], address: 'Calle 1', city: 'Santiago', lat: -33.4, lng: -70.6, ownerId: owner.id },
    });
    return venue.id;
  }

  function patch(id: string, body: Record<string, unknown>): request.Test {
    return request(app).patch(`/api/venues/${id}`).set('Authorization', bearerFor(owner)).send(body);
  }

  function rowOf(id: string): Promise<{ name: string; lat: number | null; lng: number | null; archived: boolean }> {
    return prisma.venue.findUniqueOrThrow({ where: { id }, select: { name: true, lat: true, lng: true, archived: true } });
  }

  /**
   * Archiva la cancha con una escritura real (`prisma.venue.update` original)
   * justo ANTES de la primera escritura del servicio. Intercepta `updateMany`
   * (el código real) y también `update`, para que la prueba de mutación de
   * AC-4 (`update` sin `archived: false`) recorra la misma carrera y falle por
   * el motivo correcto: editó una cancha archivada.
   */
  function archiveBeforeWrite(id: string): { writes: () => number } {
    const realUpdate = prisma.venue.update.bind(prisma.venue);
    const realUpdateMany = prisma.venue.updateMany.bind(prisma.venue);
    let writes = 0;
    const before = async (): Promise<void> => {
      writes += 1;
      if (writes === 1) {
        await realUpdate({ where: { id }, data: { archived: true } });
      }
    };
    jest.spyOn(prisma.venue, 'updateMany').mockImplementation(((args: Parameters<typeof realUpdateMany>[0]) =>
      before().then(() => realUpdateMany(args))) as unknown as typeof prisma.venue.updateMany);
    jest.spyOn(prisma.venue, 'update').mockImplementation(((args: Parameters<typeof realUpdate>[0]) =>
      before().then(() => realUpdate(args))) as unknown as typeof prisma.venue.update);
    return { writes: () => writes };
  }

  it('AC-1: DELETE entre la lectura y la escritura del PATCH { name } → 409 archivada y name no cambia', async () => {
    const id = await createVenue();
    const race = archiveBeforeWrite(id);

    const res = await patch(id, { name: 'Editada' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: VENUE_ARCHIVED_MESSAGE });
    expect(await rowOf(id)).toEqual({ name: 'Original', lat: -33.4, lng: -70.6, archived: true });
    expect(race.writes()).toBe(1);
  });

  it('AC-2: mismo escenario con lat/lng en el body (rama SCRUM-102) → 409 archivada y la fila no cambia', async () => {
    const id = await createVenue();
    const race = archiveBeforeWrite(id);

    const res = await patch(id, { name: 'Editada', lat: -33.5, lng: -70.7 });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: VENUE_ARCHIVED_MESSAGE });
    expect(await rowOf(id)).toEqual({ name: 'Original', lat: -33.4, lng: -70.6, archived: true });
    // count 0 → relee, la ve archivada y corta sin reintentar la escritura.
    expect(race.writes()).toBe(1);
  });

  it('AC-3 (control positivo): sin carrera, PATCH { name, lat, lng } → 200 y el cambio queda persistido', async () => {
    const id = await createVenue();
    const res = await patch(id, { name: 'Editada', lat: -33.5, lng: -70.7 });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id, name: 'Editada', lat: -33.5, lng: -70.7, archived: false });
    expect(await rowOf(id)).toEqual({ name: 'Editada', lat: -33.5, lng: -70.7, archived: false });
  });

  it('AC-5: DELETE condicional e idempotente → 204, 204 y la fila sigue (archived=true); un ajeno no la archiva', async () => {
    const id = await createVenue();
    const stranger = await createUser('stranger-patchrace@int.fenix.test');
    const del = (user: IntUser): request.Test =>
      request(app).delete(`/api/venues/${id}`).set('Authorization', bearerFor(user));

    expect((await del(stranger)).status).toBe(403);
    expect((await rowOf(id)).archived).toBe(false);
    expect((await del(owner)).status).toBe(204);
    expect((await del(owner)).status).toBe(204);
    expect(await rowOf(id)).toEqual({ name: 'Original', lat: -33.4, lng: -70.6, archived: true });
  });
});
