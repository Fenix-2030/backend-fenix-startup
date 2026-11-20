import request from 'supertest';
import { clock } from '../../src/utils/clock';
import { VENUE_OVERLAP_CONSTRAINT } from '../../src/utils/prismaErrors';
import { bearerFor, createIntegrationApp, describeIntegration, prisma, resetDatabase, seedWorld, type IntWorld } from './helpers/db';

/**
 * SCRUM-106 (AC-4, match-path): plan REAL de la consulta de ocupación de
 * `GET /api/venues/:id/occupancy`, con volumen y estadísticas (ANALYZE).
 *
 * El SQL no se escribe a mano: se captura el que Prisma envía al atender la
 * request (evento `query` de un cliente con log, inyectado solo en esta suite)
 * y se le hace EXPLAIN con los mismos parámetros. Si alguien cambia la
 * consulta del servicio, el test evalúa la consulta nueva.
 *
 * Plan medido en PG17 (20 000 partidos, 50 canchas, 1/3 confirmados): Bitmap
 * Index Scan sobre el GiST PARCIAL de la exclusion constraint
 * `matches_venue_no_overlap` (WHERE status = 'confirmado') con Index Cond por
 * "venueId"; el rango se filtra después. El test exige ese índice por nombre
 * exacto y falla si cae a Seq Scan o a otro índice.
 */
jest.mock('../../src/config/prisma', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { PrismaPg } = require('@prisma/adapter-pg') as typeof import('@prisma/adapter-pg');
  const { PrismaClient } = require('@prisma/client') as typeof import('@prisma/client');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
    log: [{ emit: 'event', level: 'query' }],
  });
  return { prisma: client };
});

interface QueryEvent {
  query: string;
  params: string;
}

const MATCHES = 20_000;
const VENUES = 50;

describeIntegration('Ocupación: plan de la consulta con volumen (SCRUM-106 AC-4, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  const captured: QueryEvent[] = [];

  beforeAll(async () => {
    jest.spyOn(clock, 'now').mockReturnValue(new Date('2026-01-20T15:00:00.000Z'));
    await resetDatabase();
    world = await seedWorld();
    // Volumen: 50 canchas (la de seedWorld + 49), un partido por cancha cada 2 h, 1/3 confirmados (sin solapes).
    await prisma.$executeRawUnsafe(
      `INSERT INTO "venues" ("id","name","sports","address","city","ownerId","updatedAt")
       SELECT 'plan-v' || g, 'V' || g, ARRAY['futbol'], 'a', 'c', $1, now() FROM generate_series(2, ${VENUES}) g`,
      world.outsider.id,
    );
    await prisma.$executeRawUnsafe(
      `INSERT INTO "matches" ("id","sport","venueId","startAt","endAt","status","ownerId","updatedAt")
       SELECT 'plan-m' || g, 'futbol',
              CASE WHEN g % ${VENUES} = 0 THEN $1 ELSE 'plan-v' || (g % ${VENUES} + 1) END,
              ts, ts + interval '1 hour',
              CASE WHEN g % 3 = 0 THEN 'confirmado' ELSE 'propuesto' END, $2, now()
       FROM (SELECT g, timestamp '2026-01-01' + ((g / ${VENUES}) * interval '2 hours') AS ts
             FROM generate_series(1, ${MATCHES}) g) s`,
      world.venueId,
      world.proposer.id,
    );
    await prisma.$executeRawUnsafe('ANALYZE "matches"');
    (prisma as unknown as { $on: (e: 'query', cb: (ev: QueryEvent) => void) => void }).$on('query', (ev) => {
      captured.push({ query: ev.query, params: ev.params });
    });
  }, 60_000);

  afterAll(async () => {
    jest.restoreAllMocks();
    await resetDatabase();
    // Estadísticas de tabla vacía otra vez, para no influir en otras suites.
    await prisma.$executeRawUnsafe('ANALYZE "matches"');
  });

  it('la request responde y la consulta de partidos usa el GiST parcial matches_venue_no_overlap (sin Seq Scan)', async () => {
    captured.length = 0;
    const res = await request(app)
      .get(`/api/venues/${world.venueId}/occupancy?from=2026-01-20&days=7`)
      .set('Authorization', bearerFor(world.rivalPlayer));
    expect(res.status).toBe(200);
    expect(res.body.data.blocks.length).toBeGreaterThan(0);

    const occupancy = captured.filter((q) => /FROM "public"\."matches"/.test(q.query));
    expect(occupancy).toHaveLength(1);
    const { query, params } = occupancy[0]!;
    const values = JSON.parse(params) as unknown[];

    const plan = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN ${query}`, ...values);
    const text = plan.map((r) => r['QUERY PLAN']).join('\n');

    expect(text).not.toContain('Seq Scan');
    expect(text).toMatch(new RegExp(`(Bitmap )?Index (Only )?Scan (using |on )"?${VENUE_OVERLAP_CONSTRAINT}"?`));
    // Ningún otro índice de matches participa (ni matches_venueId_idx ni el compuesto).
    expect(text).not.toMatch(/matches_venueId_idx|matches_venueId_startAt_idx|matches_startAt_idx/);
    expect(text).toMatch(/Index Cond: \("venueId" = /);
  });
});
