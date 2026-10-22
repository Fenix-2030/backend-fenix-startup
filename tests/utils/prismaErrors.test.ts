import express from 'express';
import request from 'supertest';
import { errorHandler } from '../../src/app';
import { ApiError } from '../../src/utils/httpError';
import { mapPrismaError, SERVICE_BUSY_MESSAGE } from '../../src/utils/prismaErrors';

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
    expect(res.body).toEqual({ status: 'error', message: 'Servicio ocupado, reintentá en unos segundos' });
  });
});
