import jwt from 'jsonwebtoken';
import request from 'supertest';
import {
  TEST_JWT_SECRET,
  VALID_EMAIL,
  VALID_NOMBRE,
  VALID_PASSWORD,
  createTestApp,
  getSetCookieHeader,
} from '../../helpers/authTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';
import { RATE_LIMIT_MESSAGE } from '../../../src/modules/auth/routes';

describe('POST /api/auth/login', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  async function registerUser(app: ReturnType<typeof createTestApp>): Promise<void> {
    const res = await request(app).post('/api/auth/register').send({
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
      nombre: VALID_NOMBRE,
    });
    expect(res.status).toBe(201);
  }

  it('BE-05: login exitoso → 200 con mismo shape que register (user + accessToken + cookie)', async () => {
    const app = createTestApp();
    await registerUser(app);

    const res = await request(app).post('/api/auth/login').send({
      email: '  CAPITAN@Fenix.APP ',
      password: VALID_PASSWORD,
    });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const { user, accessToken } = res.body.data;
    expect(user.email).toBe(VALID_EMAIL);
    expect(user.nombre).toBe(VALID_NOMBRE);
    expect(user.createdAt).toBe('2026-10-20T12:00:00.000Z');
    expect(user.passwordHash).toBeUndefined();

    const claims = jwt.verify(accessToken, TEST_JWT_SECRET) as jwt.JwtPayload;
    expect(claims.sub).toBe(user.id);
    expect(claims.type).toBe('access');

    const cookie = getSetCookieHeader(res);
    expect(cookie).toContain('refreshToken=');
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/api\/auth/);
  });

  it.each([
    { desc: 'email inexistente', body: { email: 'nadie@fenix.app', password: VALID_PASSWORD } },
    { desc: 'password incorrecta', body: { email: VALID_EMAIL, password: 'password-errada-99' } },
  ])('BE-06: 401 con mensaje ÚNICO — $desc', async ({ body }) => {
    const app = createTestApp();
    await registerUser(app);

    const res = await request(app).post('/api/auth/login').send(body);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Credenciales inválidas' });
  });

  it('BE-07: body JSON malformado → 400 con el envelope del errorHandler', async () => {
    const res = await request(createTestApp())
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": "broken');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'error', message: 'JSON inválido en el body' });
  });

  it('BE-08: 11° request en <60s desde la misma IP → 429 con mensaje del rate limit', async () => {
    const app = createTestApp();
    const attempts = Array.from({ length: 10 }, (_, i) =>
      request(app).post('/api/auth/login').send({ email: `u${i}@fenix.app`, password: 'x'.repeat(73) }),
    );
    for (const attempt of attempts) {
      // Cuerpos que fallan validación (sin bcrypt) igual cuentan para el limiter.
      const res = await attempt;
      expect(res.status).toBe(400);
    }

    const eleventh = await request(app)
      .post('/api/auth/login')
      .send({ email: VALID_EMAIL, password: VALID_PASSWORD });

    expect(eleventh.status).toBe(429);
    expect(eleventh.body).toEqual({
      status: 'error',
      message: RATE_LIMIT_MESSAGE,
    });
  }, 15000);

  it('el rate limit también aplica a /register (instancia separada de /login)', async () => {
    const app = createTestApp();
    for (let i = 0; i < 10; i += 1) {
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email: `u${i}@fenix.app`, password: 'x'.repeat(73), nombre: 'X' });
      expect(res.status).toBe(400);
    }
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: VALID_EMAIL, password: VALID_PASSWORD, nombre: VALID_NOMBRE });
    expect(res.status).toBe(429);
  }, 15000);
});
