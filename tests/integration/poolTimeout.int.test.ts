import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import request from 'supertest';
import { PG_POOL_OPTIONS, pgAdapterConfig } from '../../src/config/prisma';
import { TX_OPTIONS } from '../../src/config/transactions';
import { ApiError } from '../../src/utils/httpError';
import { mapPrismaError, PG_POOL_CONNECT_TIMEOUT_MESSAGE, SERVICE_BUSY_MESSAGE } from '../../src/utils/prismaErrors';
import { testDatabaseUrl } from './helpers/safety';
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
 * SCRUM-109 (match-path): con el pool de `pg` agotado, una request debe fallar
 * en ≈ `connectionTimeoutMillis` con 503 SERVICE_BUSY, no quedar colgada.
 * Todo contra Postgres real; las conexiones se ocupan con `pg_sleep` reales.
 */
const TIMEOUT_MS = PG_POOL_OPTIONS.connectionTimeoutMillis;
/** Margen para el event loop y el CI (lento): sigue muy por debajo de los 30 s de Heroku. */
const MARGIN_MS = 2000;

/** Cliente aparte (pool propio) para observar pg_stat_activity mientras el pool bajo prueba está lleno. */
let monitor: PrismaClient;

/**
 * Ocupa `n` conexiones del cliente con `pg_sleep(seconds)` y espera a verlas activas.
 * Devuelve `{ done }` (no la promesa suelta: un async la adoptaría y esperaría el sleep).
 */
async function occupyConnections(client: PrismaClient, n: number, seconds: number): Promise<{ done: Promise<unknown> }> {
  const all = Promise.all(
    // `::text`: pg_sleep devuelve void y Prisma no lo deserializa. `.then` arranca la consulta (es lazy).
    Array.from({ length: n }, () => client.$queryRawUnsafe(`SELECT pg_sleep(${seconds})::text AS s`).then((r) => r)),
  );
  const deadline = Date.now() + 5000;
  for (;;) {
    const rows = await monitor.$queryRawUnsafe<{ n: bigint }[]>(
      `SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND state = 'active' AND query LIKE 'SELECT pg_sleep(${seconds})%'`,
    );
    if (Number(rows[0]?.n) >= n) return { done: all };
    if (Date.now() > deadline) throw new Error('no se ocuparon las conexiones a tiempo');
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('se esperaba un error y no hubo');
}

describeIntegration('Pool de adapter-pg agotado → falla rápido con 503 (SCRUM-109, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeAll(async () => {
    monitor = new PrismaClient({ adapter: new PrismaPg({ connectionString: testDatabaseUrl(), max: 1 }) });
    await resetDatabase();
    world = await seedWorld();
    await insertMatch(world);
  });

  afterAll(async () => {
    await resetDatabase();
    await monitor.$disconnect();
  });

  it.each([
    ['$queryRaw', (c: PrismaClient) => c.$queryRaw`SELECT 1`],
    ['consulta del ORM', (c: PrismaClient) => c.user.findMany()],
    // maxWait > connectionTimeoutMillis para aislar el error del pool (con TX_OPTIONS ambos son 5 s y
    // puede ganar P2028, que ya mapea a 503 desde SCRUM-43; ver el caso siguiente).
    [
      'abrir $transaction',
      (c: PrismaClient) => c.$transaction(async (tx) => tx.user.findMany(), { maxWait: TIMEOUT_MS * 3 }),
    ],
  ])(
    'AC-2 (%s): pool max 1 ocupado por pg_sleep → falla en ≤ connectionTimeoutMillis + margen con la forma real de pg-pool',
    async (_label, run) => {
      // Cliente aparte con la MISMA config de producción salvo max: 1.
      const single = new PrismaClient({ adapter: new PrismaPg({ ...pgAdapterConfig(testDatabaseUrl()), max: 1 }) });
      try {
        await single.$queryRaw`SELECT 1`;
        const holder = await occupyConnections(single, 1, 8);
        const t0 = Date.now();
        const err = await captureError(() => run(single));
        const elapsed = Date.now() - t0;
        await holder.done;

        expect(elapsed).toBeGreaterThanOrEqual(TIMEOUT_MS - 100);
        expect(elapsed).toBeLessThanOrEqual(TIMEOUT_MS + MARGIN_MS);
        // Forma real (Prisma 7.10.1 + pg-pool 3.14.0): Error plano de pg-pool, sin code ni meta.
        // Si un upgrade la cambia, este test se rompe en vez de dejar pasar un 500.
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(PG_POOL_CONNECT_TIMEOUT_MESSAGE);
        expect((err as { code?: unknown }).code).toBeUndefined();
        expect((err as { meta?: unknown }).meta).toBeUndefined();
        const mapped = mapPrismaError(err);
        expect(mapped).toBeInstanceOf(ApiError);
        expect(mapped?.status).toBe(503);
        expect(mapped?.message).toBe(SERVICE_BUSY_MESSAGE);

        // Liberada la conexión, el mismo pool vuelve a atender.
        await expect(single.$queryRaw`SELECT 1::int AS ok`).resolves.toEqual([{ ok: 1 }]);
      } finally {
        await single.$disconnect();
      }
    },
    30_000,
  );

  it('AC-2 ($transaction con TX_OPTIONS de la app): falla en ≤ 5 s + margen y siempre mapea a 503 (pool o P2028)', async () => {
    const single = new PrismaClient({ adapter: new PrismaPg({ ...pgAdapterConfig(testDatabaseUrl()), max: 1 }) });
    try {
      await single.$queryRaw`SELECT 1`;
      const holder = await occupyConnections(single, 1, 8);
      const t0 = Date.now();
      const err = await captureError(() => single.$transaction(async (tx) => tx.user.findMany(), TX_OPTIONS));
      const elapsed = Date.now() - t0;
      await holder.done;
      expect(elapsed).toBeLessThanOrEqual(Math.max(TIMEOUT_MS, TX_OPTIONS.maxWait) + MARGIN_MS);
      const isPool = (err as Error).message === PG_POOL_CONNECT_TIMEOUT_MESSAGE;
      const isP2028 = (err as { code?: unknown }).code === 'P2028';
      expect(isPool || isP2028).toBe(true);
      expect(mapPrismaError(err)?.status).toBe(503);
    } finally {
      await single.$disconnect();
    }
  }, 30_000);

  it('AC-3: GET /api/matches con el pool de la app agotado → 503 SERVICE_BUSY sin detalles, y vuelve a 200 al liberarse', async () => {
    const auth = bearerFor(world.proposer);
    const ok = await request(app).get('/api/matches?scope=all').set('Authorization', auth);
    expect(ok.status).toBe(200);

    // Ocupa las `max` conexiones del singleton de la app (config de producción).
    const holder = await occupyConnections(prisma, PG_POOL_OPTIONS.max, 8);
    const t0 = Date.now();
    const busy = await request(app).get('/api/matches?scope=all').set('Authorization', auth);
    const elapsed = Date.now() - t0;
    await holder.done;

    expect(busy.status).toBe(503);
    expect(busy.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
    expect(JSON.stringify(busy.body)).not.toMatch(/timeout exceeded|pg-pool|@/);
    expect(elapsed).toBeGreaterThanOrEqual(TIMEOUT_MS - 100);
    expect(elapsed).toBeLessThanOrEqual(TIMEOUT_MS + MARGIN_MS);

    const after = await request(app).get('/api/matches?scope=all').set('Authorization', auth);
    expect(after.status).toBe(200);
    expect(after.body.data.total).toBe(1);
  }, 60_000);
});
