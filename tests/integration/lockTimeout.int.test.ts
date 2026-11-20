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
import { clock } from '../../src/utils/clock';
import { SERVICE_BUSY_RETRY_AFTER_S } from '../../src/config/transactions';

/**
 * SCRUM-99 (match-path): con Prisma 7 + adapter-pg un lock timeout de Postgres
 * (55P03) llega como `P2039` (consultas del ORM) o `P2010` ($queryRaw /
 * $executeRaw, rechazo QA 10411) y debe responder 503 SERVICE_BUSY, no 500.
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
 * Abre una transacción en OTRA conexión que toma `FOR UPDATE` sobre la fila
 * (`matches` o `Team`) y la mantiene hasta `release()`.
 */
async function holdRowLock(table: 'matches' | 'Team', id: string): Promise<{ release: () => Promise<void> }> {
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
      await tx.$queryRawUnsafe(`SELECT "id" FROM "${table}" WHERE "id" = $1 FOR UPDATE`, id);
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

const holdMatchLock = (matchId: string) => holdRowLock('matches', matchId);
const holdTeamLock = (teamId: string) => holdRowLock('Team', teamId);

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
  /**
   * Rechazo de QA (comentario 10411): un lock timeout en `$queryRaw` /
   * `$executeRaw` (lockTeamsShared, lockTeamForUpdate) llega como `P2010` con
   * el SQLSTATE en `meta.driverAdapterError` y SIN `meta.code`.
   */
  it('lock timeout real en $queryRaw → forma P2010 + originalCode 55P03 (sin meta.code) y mapPrismaError da 503', async () => {
    const lock = await holdTeamLock(world.proposerTeamId);
    let err: unknown;
    try {
      err = await captureError(() =>
        prisma.$transaction(async (tx: Tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '100ms'`);
          await tx.$queryRaw`SELECT "id" FROM "Team" WHERE "id" = ${world.proposerTeamId} FOR SHARE`;
        }),
      );
    } finally {
      await lock.release();
    }

    const shape = err as {
      code?: string;
      meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: string } } };
    };
    expect(shape.code).toBe('P2010');
    expect(shape.meta?.code).toBeUndefined();
    expect(shape.meta?.driverAdapterError?.cause?.originalCode).toBe('55P03');

    const mapped = mapPrismaError(err);
    expect(mapped?.status).toBe(503);
    expect(mapped?.message).toBe(SERVICE_BUSY_MESSAGE);
  });

  it('POST /api/matches con la fila del equipo proponente retenida → 503 SERVICE_BUSY, sin partido creado, y el reintento crea (201)', async () => {
    jest.spyOn(clock, 'now').mockReturnValue(new Date('2030-06-01T12:00:00.000Z'));
    const body = {
      sport: 'futbol',
      venueId: world.venueId,
      startAt: '2031-02-01T18:00:00.000Z',
      endAt: '2031-02-01T19:00:00.000Z',
      proposerTeamId: world.proposerTeamId,
      rivalTeamId: world.rivalTeamId,
    };
    const countBefore = await prisma.match.count();
    const lock = await holdTeamLock(world.proposerTeamId);
    let res: request.Response;
    try {
      res = await request(app).post('/api/matches').set('Authorization', bearerFor(world.proposer)).send(body);
    } finally {
      await lock.release();
    }
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
    expect(await prisma.match.count()).toBe(countBefore);

    const retry = await request(app).post('/api/matches').set('Authorization', bearerFor(world.proposer)).send(body);
    expect(retry.status).toBe(201);
    expect(await prisma.match.count()).toBe(countBefore + 1);
    jest.restoreAllMocks();
  });

  it('POST /accept con la fila del equipo rival retenida → 503 SERVICE_BUSY, el partido sigue propuesto, y el reintento confirma', async () => {
    const matchId = await insertMatch(world);
    const before = await prisma.match.findUnique({ where: { id: matchId }, select: { updatedAt: true } });
    const lock = await holdTeamLock(world.rivalTeamId);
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

    const retry = await request(app)
      .post(`/api/matches/${matchId}/accept`)
      .set('Authorization', bearerFor(world.rivalCaptain));
    expect(retry.status).toBe(200);
    expect(await statusOf(matchId)).toBe('confirmado');
  });

  it('DELETE /api/teams/:teamId (archivar) con la fila del equipo retenida → 503 SERVICE_BUSY, sin cambios, y el reintento archiva (204)', async () => {
    const team = await prisma.team.create({ data: { name: 'Lock', sport: 'futbol' } });
    await prisma.teamMember.create({ data: { teamId: team.id, userId: world.outsider.id, role: 'capitan' } });
    const pending = await insertMatch(world, { rivalTeamId: team.id });

    const lock = await holdTeamLock(team.id);
    let res: request.Response;
    try {
      res = await request(app).delete(`/api/teams/${team.id}`).set('Authorization', bearerFor(world.outsider));
    } finally {
      await lock.release();
    }
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
    const afterFail = await prisma.team.findUnique({ where: { id: team.id }, select: { archived: true } });
    expect(afterFail?.archived).toBe(false);
    expect(await statusOf(pending)).toBe('propuesto');

    const retry = await request(app).delete(`/api/teams/${team.id}`).set('Authorization', bearerFor(world.outsider));
    expect(retry.status).toBe(204);
    const afterRetry = await prisma.team.findUnique({ where: { id: team.id }, select: { archived: true } });
    expect(afterRetry?.archived).toBe(true);
    expect(await statusOf(pending)).toBe('cancelado');
  });

  it('SCRUM-220: PATCH /api/teams/:teamId con `format` y la fila del equipo retenida → 503 SERVICE_BUSY con Retry-After, sin cambios, y el reintento lo guarda', async () => {
    const team = await prisma.team.create({ data: { name: 'Lock formato', sport: 'futbol' } });
    await prisma.teamMember.create({ data: { teamId: team.id, userId: world.outsider.id, role: 'capitan' } });
    const patchFormat = (): request.Test =>
      request(app).patch(`/api/teams/${team.id}`).set('Authorization', bearerFor(world.outsider)).send({ format: 'f7' });

    const lock = await holdTeamLock(team.id);
    let res: request.Response;
    try {
      res = await patchFormat();
    } finally {
      await lock.release();
    }
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
    expect(res.headers['retry-after']).toBe(String(SERVICE_BUSY_RETRY_AFTER_S));
    const afterFail = await prisma.team.findUnique({ where: { id: team.id }, select: { format: true } });
    expect(afterFail?.format).toBeNull();

    const retry = await patchFormat();
    expect(retry.status).toBe(200);
    expect(retry.body.data.format).toBe('f7');
  });
  /**
   * SCRUM-152 (AC-1): el 503 SERVICE_BUSY por lock timeout REAL lleva
   * `Retry-After` = constante, con el body de siempre, y CORS la expone al
   * origen permitido.
   */
  it('SCRUM-152 AC-1: POST /accept con la fila del partido retenida → 503, body idéntico y Retry-After = constante', async () => {
    const matchId = await insertMatch(world);
    const lock = await holdMatchLock(matchId);
    let res: request.Response;
    try {
      res = await request(app)
        .post(`/api/matches/${matchId}/accept`)
        .set('Origin', 'http://localhost:5173')
        .set('Authorization', bearerFor(world.rivalCaptain));
    } finally {
      await lock.release();
    }
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
    expect(res.headers['retry-after']).toBe(String(SERVICE_BUSY_RETRY_AFTER_S));
    expect(res.headers['access-control-expose-headers']?.split(/\s*,\s*/)).toContain('Retry-After');
    expect(await statusOf(matchId)).toBe('propuesto');

    // El reintento (ya sin lock) no lleva Retry-After.
    const retry = await request(app)
      .post(`/api/matches/${matchId}/accept`)
      .set('Authorization', bearerFor(world.rivalCaptain));
    expect(retry.status).toBe(200);
    expect(retry.headers['retry-after']).toBeUndefined();
  });
});
