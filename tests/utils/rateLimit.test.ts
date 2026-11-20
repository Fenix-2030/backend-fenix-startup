import express, { type Request } from 'express';
import request from 'supertest';
import { ApiError } from '../../src/utils/httpError';
import { authenticatedUserId, createUserRateLimiter, USER_RATE_LIMIT_MESSAGE } from '../../src/utils/rateLimit';
import { isFootballFormat } from '../../src/utils/footballFormats';

/** App mínima: un "requireAuth" falso que pone req.user desde la cabecera x-user. */
function appWith(limiter: express.RequestHandler) {
  const app = express();
  app.use((req, _res, next) => {
    const userId = req.header('x-user');
    if (userId) (req as Request).user = { userId, email: `${userId}@example.com` } as Request['user'];
    next();
  });
  app.get('/x', limiter, (_req, res) => {
    res.json({ status: 'success' });
  });
  return app;
}

describe('utils/rateLimit (SCRUM-231)', () => {
  it('authenticatedUserId es fail-closed sin req.user', () => {
    expect(() => authenticatedUserId({} as never)).toThrow(ApiError);
    expect(authenticatedUserId({ user: { userId: 'u1', email: 'a@b.cl' } } as never)).toBe('u1');
  });

  it('cuenta por usuario y responde 429 con el mensaje por defecto', async () => {
    const app = appWith(createUserRateLimiter(1));
    await request(app).get('/x').set('x-user', 'u1').expect(200);
    const blocked = await request(app).get('/x').set('x-user', 'u1').expect(429);
    expect(blocked.body).toEqual({ status: 'error', message: USER_RATE_LIMIT_MESSAGE });
    // Otro usuario tiene su propio cupo.
    await request(app).get('/x').set('x-user', 'u2').expect(200);
  });

  it('acepta un mensaje propio', async () => {
    const app = appWith(createUserRateLimiter(1, { message: 'Más lento' }));
    await request(app).get('/x').set('x-user', 'u1').expect(200);
    const blocked = await request(app).get('/x').set('x-user', 'u1').expect(429);
    expect(blocked.body.message).toBe('Más lento');
  });
});

describe('utils/footballFormats (SCRUM-231)', () => {
  it('reconoce solo f5, f7 y f11', () => {
    expect(['f5', 'f7', 'f11'].every(isFootballFormat)).toBe(true);
    expect([null, undefined, 'f6', 'F5', 5, ''].some(isFootballFormat)).toBe(false);
  });
});
