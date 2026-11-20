import { Client } from 'pg';
import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';
import { clock } from '../../src/utils/clock';

interface VenueBody {
  id: string;
  name: string;
  address: string;
  city: string;
  comuna: { id: string; nombre: string } | null;
}

/**
 * SCRUM-123 contra PostgreSQL REAL: `MatchVenueView.comuna` sale del mismo
 * include (`venue: { include: { comuna: true } }`) en detalle, listado y las
 * respuestas de create/accept/reject.
 * - AC-1: cancha con comuna → `venue.comuna = { id, nombre }`.
 * - AC-2: cancha sin comuna (comunaId NULL) → `venue.comuna = null`, 200.
 * - AC-3: el listado NO hace consultas por fila: la cantidad de sentencias
 *   SQL es la misma con 1 partido que con varios (sin N+1).
 */
describeIntegration('Partido: venue.comuna (SCRUM-123, Postgres real)', () => {
  const app = createIntegrationApp();
  const NOW = new Date('2030-01-01T12:00:00.000Z');
  let world: IntWorld;
  let comuna: { id: string; nombre: string };
  let venueWithComunaId: string;

  beforeEach(async () => {
    await resetDatabase();
    world = await seedWorld();
    const row = await prisma.comuna.findFirst({ orderBy: { id: 'asc' } });
    if (!row) {
      throw new Error('catálogo de comunas vacío: falta la migración de SCRUM-45');
    }
    comuna = { id: row.id, nombre: row.nombre };
    const venue = await prisma.venue.create({
      data: {
        name: 'Cancha Con Comuna',
        sports: ['futbol'],
        address: 'Calle 2',
        city: 'Santiago',
        ownerId: world.outsider.id,
        comunaId: comuna.id,
      },
    });
    venueWithComunaId = venue.id;
    // SCRUM-93: el horizonte de fechas se mide contra este reloj fijo.
    jest.spyOn(clock, 'now').mockReturnValue(NOW);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function detail(user: IntUser, matchId: string): request.Test {
    return request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(user));
  }

  function list(user: IntUser): request.Test {
    return request(app).get('/api/matches?scope=all&limit=50').set('Authorization', bearerFor(user));
  }

  function propose(venueId: string, startAt: string): request.Test {
    const endAt = new Date(Date.parse(startAt) + 3600_000).toISOString();
    return request(app).post('/api/matches').set('Authorization', bearerFor(world.proposer)).send({
      sport: 'futbol',
      venueId,
      startAt,
      endAt,
      proposerTeamId: world.proposerTeamId,
      rivalTeamId: world.rivalTeamId,
    });
  }

  it('AC-1: detalle de un partido en cancha con comuna → venue.comuna = { id, nombre }', async () => {
    const matchId = await insertMatch(world, { venueId: venueWithComunaId });

    const res = await detail(world.proposer, matchId);

    expect(res.status).toBe(200);
    expect(res.body.data.venue).toEqual({
      id: venueWithComunaId,
      name: 'Cancha Con Comuna',
      address: 'Calle 2',
      city: 'Santiago',
      comuna: { id: comuna.id, nombre: comuna.nombre },
      price: null, // SCRUM-222: cancha sin precio (campo aditivo)
    });
  });

  it('AC-2: cancha sin comuna → venue.comuna null en detalle y listado (200)', async () => {
    const withoutComuna = await insertMatch(world);
    const withComuna = await insertMatch(world, { venueId: venueWithComunaId });

    const det = await detail(world.rivalPlayer, withoutComuna);
    expect(det.status).toBe(200);
    expect(det.body.data.venue).toEqual({
      id: world.venueId,
      name: 'Cancha Int',
      address: 'Calle 1',
      city: 'Córdoba',
      comuna: null,
      price: null, // SCRUM-222
    });

    const res = await list(world.proposer);
    expect(res.status).toBe(200);
    const byId = new Map((res.body.data.matches as { id: string; venue: VenueBody }[]).map((m) => [m.id, m.venue]));
    expect(byId.get(withoutComuna)?.comuna).toBeNull();
    expect(byId.get(withComuna)?.comuna).toEqual({ id: comuna.id, nombre: comuna.nombre });
  });

  it('create, accept y reject responden venue.comuna', async () => {
    const created = await propose(venueWithComunaId, '2030-02-01T18:00:00.000Z');
    expect(created.status).toBe(201);
    expect(created.body.data.venue.comuna).toEqual({ id: comuna.id, nombre: comuna.nombre });

    const accepted = await request(app)
      .post(`/api/matches/${created.body.data.id}/accept`)
      .set('Authorization', bearerFor(world.rivalCaptain));
    expect(accepted.status).toBe(200);
    expect(accepted.body.data.status).toBe('confirmado');
    expect(accepted.body.data.venue.comuna).toEqual({ id: comuna.id, nombre: comuna.nombre });

    const second = await propose(world.venueId, '2030-02-02T18:00:00.000Z');
    expect(second.status).toBe(201);
    expect(second.body.data.venue.comuna).toBeNull();
    const rejected = await request(app)
      .post(`/api/matches/${second.body.data.id}/reject`)
      .set('Authorization', bearerFor(world.rivalCaptain));
    expect(rejected.status).toBe(200);
    expect(rejected.body.data.status).toBe('rechazado');
    expect(rejected.body.data.venue.comuna).toBeNull();
  });

  it('AC-3: GET /api/matches?scope=all&limit=50 resuelve la comuna sin consultas por fila (sin N+1)', async () => {
    // Cuenta TODAS las sentencias que el driver pg envía a Postgres durante el request.
    async function sqlStatementsOfList(): Promise<{ count: number; total: number; venues: VenueBody[] }> {
      const spy = jest.spyOn(Client.prototype, 'query');
      try {
        const res = await list(world.proposer);
        expect(res.status).toBe(200);
        const matches = res.body.data.matches as { venue: VenueBody }[];
        return { count: spy.mock.calls.length, total: res.body.data.total, venues: matches.map((m) => m.venue) };
      } finally {
        spy.mockRestore();
      }
    }

    await insertMatch(world, { venueId: venueWithComunaId });
    const one = await sqlStatementsOfList();
    expect(one.total).toBe(1);

    // 7 partidos más, mezclando canchas con y sin comuna.
    for (let i = 0; i < 7; i += 1) {
      await insertMatch(world, i % 2 === 0 ? {} : { venueId: venueWithComunaId });
    }
    const many = await sqlStatementsOfList();

    expect(many.total).toBe(8);
    expect(many.venues).toHaveLength(8);
    expect(many.venues.filter((v) => v.comuna !== null)).toHaveLength(4);
    expect(many.venues.filter((v) => v.comuna === null)).toHaveLength(4);
    for (const venue of many.venues.filter((v) => v.comuna !== null)) {
      expect(venue.comuna).toEqual({ id: comuna.id, nombre: comuna.nombre });
    }
    // Mismo número de sentencias con 1 que con 8 partidos: la comuna no agrega
    // una consulta por fila.
    expect(one.count).toBeGreaterThan(0);
    expect(many.count).toBe(one.count);
  });
});
