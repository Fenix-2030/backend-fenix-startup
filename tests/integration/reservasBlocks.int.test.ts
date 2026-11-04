import request from 'supertest';
import { clock } from '../../src/utils/clock';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-24 (Reservas A) contra Postgres real: bloques al proponer, aviso de
 * horario ocupado (409 sin escribir), ocupación de cancha con ventana
 * DST-safe en America/Santiago e índice (venueId, startAt).
 * Verificado en PG16 local; PG17 lo confirma el CI del runner.
 */
const CL = (local: string): Date => new Date(local);

describeIntegration('Reservas A: bloques, horario ocupado y ocupación (SCRUM-24, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  let otherVenueId: string;

  // SCRUM-93: startAt ≤ now + 365 d y `from` en [hoy − 365, hoy + 365]. Reloj
  // fijo para que las fechas de la suite no venzan: hoy = 2026-12-04 en Chile.
  const NOW = new Date('2026-12-05T02:30:00.000Z');

  beforeEach(async () => {
    jest.spyOn(clock, 'now').mockReturnValue(NOW);
    await resetDatabase();
    world = await seedWorld();
    const other = await prisma.venue.create({
      data: { name: 'Otra Int', sports: ['futbol'], address: 'Calle 2', city: 'Santiago', ownerId: world.outsider.id },
    });
    otherVenueId = other.id;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function propose(startAt: string, endAt: string): request.Test {
    return request(app)
      .post('/api/matches')
      .set('Authorization', bearerFor(world.proposer))
      .send({
        sport: 'futbol',
        venueId: world.venueId,
        startAt,
        endAt,
        proposerTeamId: world.proposerTeamId,
        rivalTeamId: world.rivalTeamId,
      });
  }

  async function counts(): Promise<{ matches: number; links: number }> {
    return { matches: await prisma.match.count(), links: await prisma.matchTeam.count() };
  }

  it('el índice matches_venueId_startAt_idx existe y se mantiene matches_venueId_idx', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE tablename = 'matches' AND indexname IN ('matches_venueId_startAt_idx', 'matches_venueId_idx')
      ORDER BY indexname`;
    expect(rows.map((r) => r.indexname)).toEqual(['matches_venueId_idx', 'matches_venueId_startAt_idx']);
    expect(rows[1].indexdef).toContain('("venueId", "startAt")');
  });

  it('AC-01: 19:00–20:30 hora de Chile → 201 propuesto', async () => {
    const res = await propose('2027-01-15T19:00:00-03:00', '2027-01-15T20:30:00-03:00');
    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('propuesto');
  });

  it('AC-02/AC-03: fuera de bloque o duración inválida → 400 por campo y sin filas', async () => {
    const before = await counts();
    const off = await propose('2027-01-15T19:15:00-03:00', '2027-01-15T20:15:00-03:00');
    const long = await propose('2027-01-15T19:00:00-03:00', '2027-01-15T21:30:00-03:00');
    expect(off.status).toBe(400);
    expect(off.body.errors.map((e: { field: string }) => e.field)).toEqual(['startAt']);
    expect(long.status).toBe(400);
    expect(long.body.errors.map((e: { field: string }) => e.field)).toEqual(['endAt']);
    expect(await counts()).toEqual(before);
  });

  it('AC-04: confirmado 19:00–20:00 → 19:30–20:30 da 409 sin escribir; 20:00–21:00 y otra cancha dan 201', async () => {
    await insertMatch(world, {
      status: 'confirmado',
      startAt: CL('2027-01-15T19:00:00-03:00'),
      endAt: CL('2027-01-15T20:00:00-03:00'),
    });
    const before = await counts();

    const clash = await propose('2027-01-15T19:30:00-03:00', '2027-01-15T20:30:00-03:00');
    expect(clash.status).toBe(409);
    expect(clash.body).toEqual({ status: 'error', message: 'La cancha ya tiene un partido confirmado en ese horario' });
    expect(await counts()).toEqual(before);

    const contiguous = await propose('2027-01-15T20:00:00-03:00', '2027-01-15T21:00:00-03:00');
    expect(contiguous.status).toBe(201);

    const otherVenue = await request(app)
      .post('/api/matches')
      .set('Authorization', bearerFor(world.proposer))
      .send({
        sport: 'futbol',
        venueId: otherVenueId,
        startAt: '2027-01-15T19:00:00-03:00',
        endAt: '2027-01-15T20:00:00-03:00',
        proposerTeamId: world.proposerTeamId,
        rivalTeamId: world.rivalTeamId,
      });
    expect(otherVenue.status).toBe(201);
  });

  it('AC-05: propuesto, rechazado o cancelado en el mismo horario no ocupan → 201', async () => {
    for (const status of ['propuesto', 'rechazado', 'cancelado']) {
      await insertMatch(world, {
        status,
        startAt: CL('2027-01-15T19:00:00-03:00'),
        endAt: CL('2027-01-15T20:00:00-03:00'),
      });
    }
    const res = await propose('2027-01-15T19:00:00-03:00', '2027-01-15T20:00:00-03:00');
    expect(res.status).toBe(201);
  });

  it('AC-06: occupancy?from=2026-12-05&days=1 → exactamente 3 bloques ordenados, solo startAt/endAt', async () => {
    const seed = (start: string, end: string, status = 'confirmado', venueId?: string): Promise<string> =>
      insertMatch(world, { status, startAt: CL(start), endAt: CL(end), venueId });
    await seed('2026-12-05T10:00:00-03:00', '2026-12-05T11:00:00-03:00');
    await seed('2026-12-05T23:00:00-03:00', '2026-12-06T00:00:00-03:00');
    await seed('2026-12-04T23:30:00-03:00', '2026-12-05T00:30:00-03:00');
    await seed('2026-12-06T10:00:00-03:00', '2026-12-06T11:00:00-03:00');
    await seed('2026-12-05T15:00:00-03:00', '2026-12-05T16:00:00-03:00', 'propuesto');
    await seed('2026-12-05T16:00:00-03:00', '2026-12-05T17:00:00-03:00', 'cancelado');
    await seed('2026-12-05T12:00:00-03:00', '2026-12-05T13:00:00-03:00', 'confirmado', otherVenueId);

    const res = await request(app)
      .get(`/api/venues/${world.venueId}/occupancy?from=2026-12-05&days=1`)
      .set('Authorization', bearerFor(world.rivalPlayer));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'success',
      data: {
        venueId: world.venueId,
        from: '2026-12-05',
        days: 1,
        blocks: [
          { startAt: '2026-12-05T02:30:00.000Z', endAt: '2026-12-05T03:30:00.000Z' },
          { startAt: '2026-12-05T13:00:00.000Z', endAt: '2026-12-05T14:00:00.000Z' },
          { startAt: '2026-12-06T02:00:00.000Z', endAt: '2026-12-06T03:00:00.000Z' },
        ],
      },
    });
  });

  it('AC-07: sin params → from = hoy en Chile y days = 7; days=15 → 400', async () => {
    const ok = await request(app)
      .get(`/api/venues/${world.venueId}/occupancy`)
      .set('Authorization', bearerFor(world.rivalPlayer));
    expect(ok.status).toBe(200);
    expect(ok.body.data).toMatchObject({ from: '2026-12-04', days: 7 });

    const bad = await request(app)
      .get(`/api/venues/${world.venueId}/occupancy?days=15`)
      .set('Authorization', bearerFor(world.rivalPlayer));
    expect(bad.status).toBe(400);
    expect(bad.body.errors).toEqual([{ field: 'days', message: 'days debe ser un entero entre 1 y 14' }]);
  });

  it('AC-08: 401 sin token · 404 archivada ajena o inexistente · 200 archivada propia', async () => {
    await prisma.venue.update({ where: { id: world.venueId }, data: { archived: true } });

    const anonymous = await request(app).get(`/api/venues/${world.venueId}/occupancy`);
    expect(anonymous.status).toBe(401);

    const foreign = await request(app)
      .get(`/api/venues/${world.venueId}/occupancy`)
      .set('Authorization', bearerFor(world.proposer));
    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual({ status: 'error', message: 'Cancha no encontrada' });

    const missing = await request(app)
      .get('/api/venues/no-existe-xyz/occupancy')
      .set('Authorization', bearerFor(world.proposer));
    expect(missing.status).toBe(404);

    const own = await request(app)
      .get(`/api/venues/${world.venueId}/occupancy`)
      .set('Authorization', bearerFor(world.outsider));
    expect(own.status).toBe(200);
  });

  it('AC-09: día del salto a horario de verano (2027-09-05): solo entra el 01:00–02:00', async () => {
    await insertMatch(world, {
      status: 'confirmado',
      startAt: CL('2027-09-05T01:00:00-03:00'),
      endAt: CL('2027-09-05T02:00:00-03:00'),
    });
    await insertMatch(world, {
      status: 'confirmado',
      startAt: CL('2027-09-04T22:00:00-04:00'),
      endAt: CL('2027-09-04T23:00:00-04:00'),
    });

    const res = await request(app)
      .get(`/api/venues/${world.venueId}/occupancy?from=2027-09-05&days=1`)
      .set('Authorization', bearerFor(world.rivalPlayer));

    expect(res.status).toBe(200);
    expect(res.body.data.blocks).toEqual([{ startAt: '2027-09-05T04:00:00.000Z', endAt: '2027-09-05T05:00:00.000Z' }]);
  });

  it('el plan de la consulta de ocupación puede usar el índice (venueId, startAt)', async () => {
    // Con enable_seqscan=off se fuerza a elegir entre índices: debe aparecer el compuesto.
    const plan = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      return tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
        `EXPLAIN SELECT "startAt", "endAt" FROM "matches"
         WHERE "venueId" = $1 AND "status" = 'confirmado' AND "startAt" < $2 AND "endAt" > $3
         ORDER BY "startAt" ASC, "id" ASC LIMIT 500`,
        world.venueId,
        new Date('2026-12-06T03:00:00.000Z'),
        new Date('2026-12-05T03:00:00.000Z'),
      );
    });
    // SCRUM-18: la exclusion constraint agrega un índice GiST parcial
    // (venueId, tsrange) WHERE status='confirmado' que también sirve a esta
    // consulta. Con la tabla casi vacía el planner elige entre ese, el
    // compuesto y "matches_venueId_idx" según los datos sembrados, así que se
    // exige que entre por un índice de venueId y que no recorra la tabla. Que
    // el compuesto existe lo prueba el test de pg_indexes de arriba.
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');
    expect(text).toMatch(
      /Index (Only )?Scan (using|on) "?(matches_venueId_startAt_idx|matches_venueId_idx|matches_venue_no_overlap)"?/,
    );
    expect(text).not.toContain('Seq Scan');
  });
});
