import express from 'express';
import request from 'supertest';
import { errorHandler } from '../../src/app';
import { ApiError } from '../../src/utils/httpError';
import {
  isVenueOverlapError,
  mapPrismaError,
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
describe('isVenueOverlapError + mapPrismaError (SCRUM-18)', () => {
  const prisma7Overlap = Object.assign(
    new Error('Invalid `tx.match.updateMany()` invocation: Database error. Code: `23P01`.'),
    {
      name: 'PrismaClientKnownRequestError',
      code: 'P2039',
      meta: { modelName: 'Match', driverAdapterError: { cause: { originalCode: '23P01', kind: 'postgres' } } },
    },
  );
  const prisma6Overlap = Object.assign(
    new Error(
      'PostgresError { code: "23P01", message: "conflicting key value violates exclusion constraint \\"matches_venue_no_overlap\\"" }',
    ),
    { name: 'PrismaClientUnknownRequestError' },
  );
  const prisma7LockTimeout = Object.assign(new Error('Invalid `tx.match.updateMany()` invocation'), {
    name: 'PrismaClientKnownRequestError',
    code: 'P2039',
    meta: { driverAdapterError: { cause: { originalCode: '55P03' } } },
  });

  it.each([
    ['Prisma 7 (P2039 + originalCode 23P01)', prisma7Overlap],
    ['Prisma 6 (nombre de la constraint en message)', prisma6Overlap],
  ])('%s → true y mapea a 409 con el mensaje del contrato', (_label, err) => {
    expect(isVenueOverlapError(err)).toBe(true);
    const mapped = mapPrismaError(err);
    expect(mapped).toBeInstanceOf(ApiError);
    expect(mapped?.status).toBe(409);
    expect(mapped?.message).toBe(VENUE_SLOT_TAKEN_MESSAGE);
    expect(mapped?.errors).toBeUndefined();
  });

  it.each([
    ['lock timeout de Prisma 7 (originalCode 55P03)', prisma7LockTimeout],
    ['P2002', Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })],
    ['P2028', Object.assign(new Error('Transaction API error'), { code: 'P2028' })],
    ['Error genérico', new Error('x')],
    ['objeto plano que imita la forma (no es Error)', { message: 'matches_venue_no_overlap', meta: { driverAdapterError: { cause: { originalCode: '23P01' } } } }],
    ['null', null],
    ['string', 'matches_venue_no_overlap'],
  ])('%s → false', (_label, err) => {
    expect(isVenueOverlapError(err)).toBe(false);
  });

  it('el mensaje del contrato es el de la tarjeta', () => {
    expect(VENUE_SLOT_TAKEN_MESSAGE).toBe('Ese horario ya lo tomó otro partido en esta cancha');
  });
});

describe('errorHandler + 23P01 (SCRUM-18)', () => {
  const app = express();
  app.post('/accept', (_req, _res, next) =>
    next(
      Object.assign(new Error('Database error. Code: `23P01`.'), {
        code: 'P2039',
        meta: { driverAdapterError: { cause: { originalCode: '23P01' } } },
      }),
    ),
  );
  app.use(errorHandler);

  it('responde 409 con el envelope estándar, sin errors ni stack', async () => {
    const res = await request(app).post('/accept');
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: 'Ese horario ya lo tomó otro partido en esta cancha' });
  });
});
