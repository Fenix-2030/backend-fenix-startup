import request from 'supertest';
import { SERVICE_BUSY_RETRY_AFTER_S } from '../../src/config/transactions';
import { SERVICE_BUSY_MESSAGE } from '../../src/utils/prismaErrors';
import { bearerFor, createIntegrationApp, createUser, describeIntegration, prisma, resetDatabase, type IntUser } from './helpers/db';

/**
 * SCRUM-224 · `PUT /api/users/me/availability` cuando la fila del usuario está
 * tomada más tiempo que `lock_timeout`: responde 503 SERVICE_BUSY con
 * `Retry-After` (reintentable), nunca 500, y no cambia nada.
 *
 * `TX_LOCK_TIMEOUT_MS` se acorta SOLO en esta suite (registro de módulos propio
 * de Jest), igual que lockTimeout.int.test.ts; el resto es código de producción.
 */
// jest.mock se eleva sobre los imports: el valor va literal dentro de la factory.
jest.mock('../../src/config/transactions', () => ({
  ...jest.requireActual('../../src/config/transactions'),
  TX_LOCK_TIMEOUT_MS: 300,
}));
const SHORT_LOCK_TIMEOUT_MS = 300;

/** Otra conexión toma `FOR NO KEY UPDATE` sobre la fila del usuario y la retiene hasta `release()`. */
async function holdUserLock(userId: string): Promise<{ release: () => Promise<void> }> {
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  let unlock!: () => void;
  const released = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const holder = prisma.$transaction(
    async (tx) => {
      await tx.$queryRawUnsafe('SELECT "id" FROM "users" WHERE "id" = $1 FOR NO KEY UPDATE', userId);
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

describeIntegration('Disponibilidad: lock timeout del usuario → 503 (SCRUM-224, Postgres real)', () => {
  const app = createIntegrationApp();
  let user: IntUser;

  beforeAll(async () => {
    await resetDatabase();
    user = await createUser('lock@int.fenix.test');
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function put(slots: object[]): request.Test {
    return request(app).put('/api/users/me/availability').set('Authorization', bearerFor(user)).send({ slots });
  }

  it('el servicio usa el lock_timeout acortado de esta suite', async () => {
    const { SET_LOCK_TIMEOUT_SQL } = await import('../../src/utils/dbLocks');
    expect(SET_LOCK_TIMEOUT_SQL).toBe(`SET LOCAL lock_timeout = '${SHORT_LOCK_TIMEOUT_MS}ms'`);
  });

  it('fila del usuario retenida más que lock_timeout → 503 con Retry-After, sin cambios; al liberarla, el PUT guarda', async () => {
    const saved = await put([{ day: 1, slot: 'manana' }]);
    expect(saved.status).toBe(200);

    const lock = await holdUserLock(user.id);
    let busy: request.Response;
    try {
      busy = await put([{ day: 7, slot: 'noche' }]);
    } finally {
      await lock.release();
    }

    expect(busy.status).toBe(503);
    expect(busy.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
    expect(busy.headers['retry-after']).toBe(String(SERVICE_BUSY_RETRY_AFTER_S));
    const get = await request(app).get('/api/users/me/availability').set('Authorization', bearerFor(user));
    expect(get.body.data).toEqual(saved.body.data);

    const retry = await put([{ day: 7, slot: 'noche' }]);
    expect(retry.status).toBe(200);
    expect(retry.body.data.slots).toEqual([{ day: 7, slot: 'noche' }]);
  });

  it('las lecturas no esperan ese lock: GET propio responde 200 con la fila del usuario retenida', async () => {
    const lock = await holdUserLock(user.id);
    try {
      const get = await request(app).get('/api/users/me/availability').set('Authorization', bearerFor(user));
      expect(get.status).toBe(200);
      expect(get.body.data.slots).toEqual([{ day: 7, slot: 'noche' }]);
    } finally {
      await lock.release();
    }
  });
});
