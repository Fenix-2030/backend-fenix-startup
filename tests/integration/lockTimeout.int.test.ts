import request from 'supertest';
import { ApiError } from '../../src/utils/httpError';
import { mapPrismaError, SERVICE_BUSY_MESSAGE } from '../../src/utils/prismaErrors';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  statusOf,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-99 (match-path): con Prisma 7 + adapter-pg un lock timeout de Postgres
 * (55P03) llega como `P2039` y debe responder 503 SERVICE_BUSY, no 500.
 * Todo contra Postgres real: el lock lo retiene OTRA conexión y la que espera
 * tiene un `lock_timeout` corto.
 *
 * `TX_LOCK_TIMEOUT_MS` se acorta SOLO en esta suite (registro de módulos
 * propio de Jest) para que el `SET LOCAL lock_timeout` del servicio venza
 * rápido; el resto del código es el de producción.
 */
// jest.mock se eleva sobre los imports: el valor va literal dentro de la factory.
jest.mock('../../src/config/transactions', () => ({
  ...jest.requireActual('../../src/config/transactions'),
  TX_LOCK_TIMEOUT_MS: 300,
}));
const SHORT_LOCK_TIMEOUT_MS = 300;

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('se esperaba un error y no hubo');
}

/**
 * Abre una transacción en OTRA conexión que toma `FOR UPDATE` sobre el
 * partido y la mantiene hasta `release()`.
 */
async function holdMatchLock(matchId: string): Promise<{ release: () => Promise<void> }> {
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  let unlock!: () => void;
  const released = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const holder = prisma.$transaction(
    async (tx: Tx) => {
      await tx.$queryRaw`SELECT "id" FROM "matches" WHERE "id" = ${matchId} FOR UPDATE`;
      locked();
      await released;
    },
    { timeout: 20_000 },
  );
  await lockTaken;
  return {
    release: async () => {
      unlock();
      await holder;
    },
  };
}

describeIntegration('Lock timeout 55P03 con Prisma 7 → 503 (SCRUM-99, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  it('el servicio usa el lock_timeout acortado de esta suite', async () => {
    const { SET_LOCK_TIMEOUT_SQL } = await import('../../src/utils/dbLocks');
    expect(SET_LOCK_TIMEOUT_SQL).toBe(`SET LOCAL lock_timeout = '${SHORT_LOCK_TIMEOUT_MS}ms'`);
  });

  it('AC-1: lock timeout real del ORM → forma P2039 + originalCode 55P03 y mapPrismaError da 503', async () => {
    const matchId = await insertMatch(world);
    const lock = await holdMatchLock(matchId);
    let err: unknown;
    try {
      err = await captureError(() =>
        prisma.$transaction(async (tx: Tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '100ms'`);
          await tx.match.updateMany({ where: { id: matchId }, data: { status: 'confirmado' } });
        }),
      );
    } finally {
      await lock.release();
    }

    // Forma real de Prisma 7: si un upgrade la cambia, este test se rompe.
    const shape = err as {
      code?: string;
      meta?: { driverAdapterError?: { cause?: { originalCode?: string } } };
    };
    expect(shape.code).toBe('P2039');
    expect(shape.meta?.driverAdapterError?.cause?.originalCode).toBe('55P03');

    const mapped = mapPrismaError(err);
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(503);
    expect(mapped?.message).toBe(SERVICE_BUSY_MESSAGE);
    expect(await statusOf(matchId)).toBe('propuesto');
  });

  it('AC-2: POST /accept mientras otra conexión retiene la fila del partido → 503 SERVICE_BUSY y el partido sigue propuesto', async () => {
    const matchId = await insertMatch(world);
    const before = await prisma.match.findUnique({ where: { id: matchId }, select: { updatedAt: true } });
    const lock = await holdMatchLock(matchId);
    let res: request.Response;
    try {
      res = await request(app)
        .post(`/api/matches/${matchId}/accept`)
        .set('Authorization', bearerFor(world.rivalCaptain));
    } finally {
      await lock.release();
    }
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });

    const after = await prisma.match.findUnique({ where: { id: matchId }, select: { status: true, updatedAt: true } });
    expect(after?.status).toBe('propuesto');
    expect(after?.updatedAt).toEqual(before?.updatedAt);

    // Liberado el lock, el mismo accept funciona: el 503 era transitorio.
    const retry = await request(app)
      .post(`/api/matches/${matchId}/accept`)
      .set('Authorization', bearerFor(world.rivalCaptain));
    expect(retry.status).toBe(200);
    expect(await statusOf(matchId)).toBe('confirmado');
  });

  it('AC-4: otros errores reales de Postgres vía Prisma 7 no se mapean a 503', async () => {
    const matchId = await insertMatch(world);
    // 23505 real: PK compuesta duplicada de match_teams.
    const dup = await captureError(() =>
      prisma.matchTeam.create({ data: { matchId, teamId: world.proposerTeamId, side: 'proponente' } }),
    );
    expect(mapPrismaError(dup)?.status).not.toBe(503);

    // 22P02 real dentro de una interactive transaction (texto inválido como uuid/fecha).
    const bad = await captureError(() =>
      prisma.$transaction(async (tx: Tx) => {
        await tx.$executeRawUnsafe(`SELECT 'no-es-fecha'::timestamp`);
      }),
    );
    expect(mapPrismaError(bad)?.status).not.toBe(503);
  });
});
