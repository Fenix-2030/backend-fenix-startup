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

  it.each([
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
