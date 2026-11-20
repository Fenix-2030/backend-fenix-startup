import express from 'express';
import request from 'supertest';
import { errorHandler } from '../../src/app';
import { ApiError } from '../../src/utils/httpError';
import {
  INVALID_TEXT_MESSAGE,
  isVenueOverlapError,
  mapPrismaError,
  PG_POOL_CONNECT_TIMEOUT_MESSAGE,
  SERVICE_BUSY_MESSAGE,
  VENUE_SLOT_TAKEN_MESSAGE,
} from '../../src/utils/prismaErrors';

/** SCRUM-43: mapeo compartido de errores de Prisma (P2028 → 503). */
describe('mapPrismaError', () => {
  it('P2028 → ApiError 503 con mensaje de reintento', () => {
    const mapped = mapPrismaError(Object.assign(new Error('Transaction API error'), { code: 'P2028' }));
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(503);
    expect(mapped?.message).toBe(SERVICE_BUSY_MESSAGE);
  });

  it('lock timeout vía $queryRaw (P2010 + meta.code 55P03, forma real de PG17) → 503', () => {
    const err = Object.assign(new Error('Raw query failed. Code: `55P03`.'), {
      code: 'P2010',
      meta: { code: '55P03', message: 'ERROR: canceling statement due to lock timeout' },
    });
    expect(mapPrismaError(err)?.status).toBe(503);
  });

  it('lock timeout vía consulta del ORM (UnknownRequestError con code "55P03", forma real de PG17) → 503', () => {
    const err = Object.assign(
      new Error(
        'Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "55P03", message: "canceling statement due to lock timeout" }) })',
      ),
      { name: 'PrismaClientUnknownRequestError' },
    );
    expect(mapPrismaError(err)?.status).toBe(503);
  });

  it.each([
    ['P2010 con otro SQLSTATE', Object.assign(new Error('x'), { code: 'P2010', meta: { code: '23505' } })],
    [
      'UnknownRequestError con otro SQLSTATE',
      Object.assign(new Error('PostgresError { code: "40P01" }'), { name: 'PrismaClientUnknownRequestError' }),
    ],
    ['Error genérico que menciona 55P03', new Error('code: "55P03"')],
    ['otro código de Prisma', Object.assign(new Error('x'), { code: 'P2002' })],
    ['Error sin código', new Error('x')],
    ['null', null],
    ['string', 'P2028'],
  ])('%s → null (sin mapeo)', (_label, err) => {
    expect(mapPrismaError(err)).toBeNull();
  });
});

describe('errorHandler + P2028', () => {
  const app = express();
  app.get('/busy', (_req, _res, next) => next(Object.assign(new Error('Transaction API error'), { code: 'P2028' })));
  app.use(errorHandler);

  it('responde 503 con el envelope estándar y sin stack', async () => {
    const res = await request(app).get('/busy');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
  });
});

/**
 * SCRUM-18: violación de la exclusion constraint de reservas. Las formas
 * reproducen las REALES (la de Prisma 7 la fija además el test de integración
 * tests/integration/reservasExclusion.int.test.ts, AC-07).
 */
/** Forma real (PG17, Prisma 7.10.1): SQLSTATE y texto de Postgres en meta.driverAdapterError.cause. */
function overlapError(opts: { code?: string; originalCode?: unknown; originalMessage?: unknown; message?: string } = {}): Error {
  const constraintMsg = 'conflicting key value violates exclusion constraint "matches_venue_no_overlap"';
  return Object.assign(new Error(opts.message ?? `Database error. Code: \`23P01\`. Message: \`${constraintMsg}\``), {
    name: 'PrismaClientKnownRequestError',
    code: opts.code ?? 'P2039',
    meta: {
      modelName: 'Match',
      driverAdapterError: {
        name: 'DriverAdapterError',
        cause: {
          originalCode: 'originalCode' in opts ? opts.originalCode : '23P01',
          originalMessage: 'originalMessage' in opts ? opts.originalMessage : constraintMsg,
          kind: 'postgres',
        },
      },
    },
  });
}

describe('isVenueOverlapError + mapPrismaError (SCRUM-18, SCRUM-106: SQLSTATE + nombre)', () => {
  const prisma7LockTimeout = Object.assign(new Error('Invalid `tx.match.updateMany()` invocation'), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2039',
    meta: { driverAdapterError: { cause: { originalCode: '55P03' } } },
  });

  it.each([
    ['ORM (P2039 + 23P01 + nombre)', overlapError()],
    ['raw query (P2010 + 23P01 + nombre)', overlapError({ code: 'P2010' })],
    [
      'mensaje de Postgres en otro idioma (lc_messages), mismo nombre',
      overlapError({ originalMessage: 'llave en conflicto viola restricción de exclusión «x» "matches_venue_no_overlap"' }),
    ],
  ])('%s → true y mapea a 409 con el mensaje del contrato', (_label, err) => {
    expect(isVenueOverlapError(err)).toBe(true);
    const mapped = mapPrismaError(err);
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(409);
    expect(mapped?.message).toBe(VENUE_SLOT_TAKEN_MESSAGE);
    expect(mapped?.errors).toBeUndefined();
  });

  it.each([
    // SCRUM-106 AC-3
    ['23P01 sin nombre (otra exclusion constraint)', overlapError({ originalMessage: 'conflicting key value violates exclusion constraint "players_no_overlap"' })],
    ['23P01 con originalMessage ausente', overlapError({ originalMessage: undefined })],
    ['23P01 con originalMessage no string', overlapError({ originalMessage: 42 })],
    ['23P01 con un nombre que empieza igual', overlapError({ originalMessage: 'exclusion constraint "matches_venue_no_overlap_v2"' })],
    ['23P01 con el nombre solo en message (no en el texto del driver)', overlapError({ originalMessage: 'otra', message: 'matches_venue_no_overlap' })],
    [
      'nombre en message sin 23P01 (forma Prisma 6, ya no se acepta)',
      Object.assign(
        new Error('PostgresError { code: "23P01", message: "conflicting key value violates exclusion constraint \\"matches_venue_no_overlap\\"" }'),
        { name: 'PrismaClientUnknownRequestError' },
      ),
    ],
    ['nombre en originalMessage con otro SQLSTATE (23505)', overlapError({ originalCode: '23505' })],
    ['lock timeout de Prisma 7 (originalCode 55P03)', prisma7LockTimeout],
    ['P2002', Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })],
    ['P2028', Object.assign(new Error('Transaction API error'), { code: 'P2028' })],
    ['Error genérico', new Error('x')],
    [
      'objeto plano que imita la forma (no es Error)',
      { message: 'x', meta: { driverAdapterError: { cause: { originalCode: '23P01', originalMessage: '"matches_venue_no_overlap"' } } } },
    ],
    ['null', null],
    ['undefined', undefined],
    ['string', 'matches_venue_no_overlap'],
  ])('%s → false', (_label, err) => {
    expect(isVenueOverlapError(err)).toBe(false);
  });

  it('23P01 de otra constraint no devuelve el 409 de reservas', () => {
    const mapped = mapPrismaError(overlapError({ originalMessage: 'conflicting key value violates exclusion constraint "players_no_overlap"' }));
    expect(mapped?.status).not.toBe(409);
    expect(mapped).toBeNull();
  });

  it('el mensaje del contrato es el de la tarjeta', () => {
    expect(VENUE_SLOT_TAKEN_MESSAGE).toBe('Ese horario ya lo tomó otro partido en esta cancha');
  });
});

describe('errorHandler + 23P01 (SCRUM-18)', () => {
  const app = express();
  app.post('/accept', (_req, _res, next) => next(overlapError()));
  app.use(errorHandler);

  it('responde 409 con el envelope estándar, sin errors ni stack', async () => {
    const res = await request(app).post('/accept');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: 'Ese horario ya lo tomó otro partido en esta cancha' });
  });
});

/**
 * SCRUM-99: lock timeout con Prisma 7 + adapter-pg (`P2039` +
 * `meta.driverAdapterError.cause.originalCode`). La forma real la fija el test
 * de integración tests/integration/lockTimeout.int.test.ts.
 */
describe('mapPrismaError: lock timeout de Prisma 7 (SCRUM-99)', () => {
  function prisma7Error(originalCode: unknown): Error {
    return Object.assign(new Error('Invalid `tx.match.updateMany()` invocation: Database error.'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2039',
      meta: {
        modelName: 'Match',
        driverAdapterError: {
          cause: { originalCode, kind: 'postgres', message: 'canceling statement due to lock timeout' },
        },
      },
    });
  }

  it('P2039 + originalCode 55P03 → ApiError 503 con SERVICE_BUSY_MESSAGE', () => {
    const mapped = mapPrismaError(prisma7Error('55P03'));
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(503);
    expect(mapped?.message).toBe(SERVICE_BUSY_MESSAGE);
    expect(mapped?.errors).toBeUndefined();
  });

  it('P2039 + 23P01 conserva su mapeo de SCRUM-18 (409), no 503', () => {
    const mapped = mapPrismaError(overlapError());
    expect(mapped?.status).toBe(409);
    expect(mapped?.message).toBe(VENUE_SLOT_TAKEN_MESSAGE);
  });

  it.each([
    ['P2039 + 23505', prisma7Error('23505')],
    ['P2039 + 40P01 (deadlock)', prisma7Error('40P01')],
    ['P2039 + originalCode no string', prisma7Error(55)],
    ['P2039 sin meta', Object.assign(new Error('x'), { code: 'P2039' })],
    ['P2039 con driverAdapterError sin cause', Object.assign(new Error('x'), { code: 'P2039', meta: { driverAdapterError: {} } })],
    [
      'otro código de Prisma con originalCode 55P03',
      Object.assign(new Error('x'), { code: 'P2002', meta: { driverAdapterError: { cause: { originalCode: '55P03' } } } }),
    ],
    ['P2039 con el texto del lock timeout pero otro SQLSTATE', Object.assign(prisma7Error('XX000'), { message: 'canceling statement due to lock timeout 55P03' })],
    ['Error genérico', new Error('canceling statement due to lock timeout')],
    ['undefined', undefined],
    ['string', 'P2039'],
  ])('%s → sin mapeo a 503', (_label, err) => {
    expect(mapPrismaError(err)?.status).not.toBe(503);
  });

  it('el errorHandler responde 503 con el envelope estándar, sin detalles del driver', async () => {
    const app = express();
    app.get('/busy7', (_req, _res, next) => next(prisma7Error('55P03')));
    app.use(errorHandler);
    const res = await request(app).get('/busy7');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
  });
});

/**
 * SCRUM-99 (rechazo QA 10411): con Prisma 7 + adapter-pg un lock timeout en
 * `$queryRaw`/`$executeRaw` llega como `P2010` con el SQLSTATE en
 * `meta.driverAdapterError.cause.originalCode` y SIN `meta.code`. La forma real
 * la fija tests/integration/lockTimeout.int.test.ts.
 */
describe('mapPrismaError: lock timeout de Prisma 7 en raw queries (P2010, SCRUM-99)', () => {
  function rawError(originalCode: unknown): Error {
    return Object.assign(new Error('Raw query failed. Code: `55P03`. Message: `canceling statement due to lock timeout`'), {
      name: 'PrismaClientKnownRequestError',
      code: 'P2010',
      meta: {
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: { originalCode, kind: 'postgres', code: originalCode, message: 'canceling statement due to lock timeout' },
        },
      },
    });
  }

  it('P2010 + originalCode 55P03 (sin meta.code) → ApiError 503 con SERVICE_BUSY_MESSAGE', () => {
    const mapped = mapPrismaError(rawError('55P03'));
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(503);
    expect(mapped?.message).toBe(SERVICE_BUSY_MESSAGE);
    expect(mapped?.errors).toBeUndefined();
  });

  it.each([
    ['P2010 + 23505', rawError('23505')],
    ['P2010 + 40P01 (deadlock)', rawError('40P01')],
    ['P2010 + 22P02', rawError('22P02')],
    ['P2010 + originalCode no string', rawError(55)],
    ['P2010 sin meta', Object.assign(new Error('x'), { code: 'P2010' })],
    ['P2010 con driverAdapterError sin cause', Object.assign(new Error('x'), { code: 'P2010', meta: { driverAdapterError: {} } })],
    ['P2010 con el texto del lock timeout pero otro SQLSTATE', Object.assign(rawError('XX000'), { message: 'canceling statement due to lock timeout code: "55P03"' })],
  ])('%s → sin mapeo a 503', (_label, err) => {
    expect(mapPrismaError(err)?.status).not.toBe(503);
  });

  it('el errorHandler responde 503 con el envelope estándar, sin detalles del driver', async () => {
    const app = express();
    app.get('/busyRaw', (_req, _res, next) => next(rawError('55P03')));
    app.use(errorHandler);
    const res = await request(app).get('/busyRaw');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
  });
});

/**
 * SCRUM-109: pool de `pg` agotado. pg-pool rechaza con un `Error` plano, sin
 * `code` ni `meta` (forma real fijada en tests/integration/poolTimeout.int.test.ts).
 */
describe('mapPrismaError: pool de pg agotado (SCRUM-109)', () => {
  const poolTimeout = (): Error => new Error('timeout exceeded when trying to connect');

  it('el message es el de pg-pool', () => {
    expect(PG_POOL_CONNECT_TIMEOUT_MESSAGE).toBe('timeout exceeded when trying to connect');
  });

  it('Error de pg-pool por connectionTimeoutMillis → ApiError 503 con SERVICE_BUSY_MESSAGE', () => {
    const mapped = mapPrismaError(poolTimeout());
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(503);
    expect(mapped?.message).toBe(SERVICE_BUSY_MESSAGE);
    expect(mapped?.errors).toBeUndefined();
  });

  it('con clientVersion (como lo deja Prisma en $queryRaw / ORM) sigue siendo 503', () => {
    expect(mapPrismaError(Object.assign(poolTimeout(), { clientVersion: '7.10.1' }))?.status).toBe(503);
  });

  it.each([
    ['mismo message pero con code', Object.assign(poolTimeout(), { code: 'P2010' })],
    ['message que solo contiene el texto', new Error('x: timeout exceeded when trying to connect')],
    ['message con otra mayúscula', new Error('Timeout exceeded when trying to connect')],
    ['objeto plano con el message', { message: 'timeout exceeded when trying to connect' }],
    ['string', 'timeout exceeded when trying to connect'],
    ['Error de conexión rechazada', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })],
    ['Error genérico', new Error('boom')],
  ])('%s → sin mapeo', (_label, err) => {
    expect(mapPrismaError(err)).toBeNull();
  });

  it('el errorHandler responde 503 con el envelope estándar, sin detalles del driver', async () => {
    const app = express();
    app.get('/pool', (_req, _res, next) => next(poolTimeout()));
    app.use(errorHandler);
    const res = await request(app).get('/pool');
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
  });
});

/**
 * SCRUM-176: U+0000 (u otro byte inválido en UTF8) en un texto → Postgres 22021.
 * Forma medida contra PG17 con Prisma 7.10.1 + adapter-pg: P2039 (ORM y
 * $transaction) y P2010 ($queryRaw); fijada en tests/integration/posts.int.test.ts.
 */
describe('mapPrismaError: texto con NUL / 22021 (SCRUM-176)', () => {
  function nulError(code: string, originalCode: unknown): Error {
    return Object.assign(new Error('Invalid `prisma.team.create()` invocation: Database error.'), {
      name: 'PrismaClientKnownRequestError',
      code,
      meta: {
        modelName: 'Team',
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: { originalCode, kind: 'postgres', code: originalCode, message: 'invalid byte sequence for encoding "UTF8": 0x00' },
        },
      },
    });
  }

  it.each([
    ['P2039 (ORM)', 'P2039'],
    ['P2010 ($queryRaw)', 'P2010'],
  ])('%s + originalCode 22021 → ApiError 400 con mensaje fijo y sin errors', (_label, code) => {
    const mapped = mapPrismaError(nulError(code, '22021'));
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(400);
    expect(mapped?.message).toBe(INVALID_TEXT_MESSAGE);
    expect(mapped?.errors).toBeUndefined();
  });

  it.each([
    ['otro código de Prisma con 22021', nulError('P2002', '22021')],
    ['P2039 con otro SQLSTATE de la clase 22', nulError('P2039', '22001')],
    ['P2039 con originalCode no string', nulError('P2039', 22021)],
    ['Error genérico con el texto de Postgres', new Error('invalid byte sequence for encoding "UTF8": 0x00 22021')],
  ])('%s → sin mapeo a 400', (_label, err) => {
    expect(mapPrismaError(err)?.status).not.toBe(400);
  });

  it('el errorHandler responde 400 con el envelope estándar, sin detalles del driver', async () => {
    const app = express();
    app.post('/nul', (_req, _res, next) => next(nulError('P2039', '22021')));
    app.use(errorHandler);
    const res = await request(app).post('/nul');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'error', message: INVALID_TEXT_MESSAGE });
    expect(JSON.stringify(res.body)).not.toMatch(/0x00|UTF8|22021/);
  });
});
