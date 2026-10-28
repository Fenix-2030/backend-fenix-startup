import request from 'supertest';
import {
  VALID_EMAIL,
  VALID_NOMBRE,
  VALID_PASSWORD,
  createTestApp,
  getSetCookieHeader,
} from '../../helpers/authTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

describe('POST /api/auth/logout', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('BE-11: 204 sin body y borra la cookie refresh (Max-Age=0 + Expires pasado)', async () => {
    const app = createTestApp();
    const register = await request(app).post('/api/auth/register').send({
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
      nombre: VALID_NOMBRE,
    });
    expect(register.status).toBe(201);

    const res = await request(app).post('/api/auth/logout')
      .set('Origin', 'http://localhost:5173');

    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    const cookie = getSetCookieHeader(res);
    expect(cookie).toContain('refreshToken=;');
    expect(cookie).toMatch(/Max-Age=0/);
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970 00:00:00 GMT/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/api\/auth/);
  });

  it('BE-11: un segundo logout sigue respondiendo 204 (idempotente)', async () => {
    const app = createTestApp();
    const first = await request(app).post('/api/auth/logout')
      .set('Origin', 'http://localhost:5173');
    expect(first.status).toBe(204);

    const second = await request(app).post('/api/auth/logout')
      .set('Origin', 'http://localhost:5173');
    expect(second.status).toBe(204);
  });
});
