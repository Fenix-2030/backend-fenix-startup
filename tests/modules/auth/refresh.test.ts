import jwt from 'jsonwebtoken';
import request from 'supertest';
import {
  TEST_JWT_SECRET,
  VALID_EMAIL,
  VALID_NOMBRE,
  VALID_PASSWORD,
  createTestApp,
  getRefreshTokenFromCookie,
} from '../../helpers/authTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

describe('POST /api/auth/refresh', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  async function registerAndGetRefreshToken(): Promise<{ app: ReturnType<typeof createTestApp>; userId: string; refreshToken: string }> {
    const app = createTestApp();
    const res = await request(app).post('/api/auth/register').send({
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
      nombre: VALID_NOMBRE,
    });
    expect(res.status).toBe(201);
    return { app, userId: res.body.data.user.id, refreshToken: getRefreshTokenFromCookie(res) };
  }

  it('BE-09: cookie refresh válida → 200 con accessToken nuevo y rotación de la cookie', async () => {
    const { app, userId, refreshToken } = await registerAndGetRefreshToken();

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `refreshToken=${refreshToken}`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(Object.keys(res.body.data)).toEqual(['accessToken']);

    const accessClaims = jwt.verify(res.body.data.accessToken, TEST_JWT_SECRET) as jwt.JwtPayload;
    expect(accessClaims.sub).toBe(userId);
    expect(accessClaims.type).toBe('access');

    // Rotación: nueva cookie refresh con valor distinto y Max-Age renovado.
    const rotated = getRefreshTokenFromCookie(res);
    expect(rotated).not.toBe(refreshToken);
    expect(res.headers['set-cookie']![0]).toMatch(/Max-Age=604800/);
    const rotatedClaims = jwt.verify(rotated, TEST_JWT_SECRET) as jwt.JwtPayload;
    expect(rotatedClaims.sub).toBe(userId);
    expect(rotatedClaims.type).toBe('refresh');
  });

  it('BE-09b: el refresh emitido por la rotación sirve para un nuevo refresh (cadena válida)', async () => {
    const { app, refreshToken } = await registerAndGetRefreshToken();
    const first = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `refreshToken=${refreshToken}`);
    expect(first.status).toBe(200);

    const rotated = getRefreshTokenFromCookie(first);
    const second = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `refreshToken=${rotated}`);
    expect(second.status).toBe(200);
  });

  it.each([
    { desc: 'sin cookie', cookie: null },
    { desc: 'cookie vacía', cookie: 'refreshToken=' },
    { desc: 'cookie inválida (garbage)', cookie: 'refreshToken=no-es-un-jwt' },
  ])('BE-10: 401 "Sesión inválida o expirada" — $desc', async ({ cookie }) => {
    const { app } = await registerAndGetRefreshToken();
    const req = request(app).post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173');
    if (cookie !== null) {
      req.set('Cookie', cookie);
    }
    const res = await req;
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });

  it('BE-10: un accessToken usado como refresh → 401 (claim type)', async () => {
    const { app, userId } = await registerAndGetRefreshToken();
    const accessToken = jwt.sign({ email: VALID_EMAIL, type: 'access' }, TEST_JWT_SECRET, {
      algorithm: 'HS256',
      subject: userId,
      expiresIn: '15m',
    });

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `refreshToken=${accessToken}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });

  it('BE-10: refresh expirado → 401', async () => {
    const { app, userId } = await registerAndGetRefreshToken();
    const expired = jwt.sign({ type: 'refresh' }, TEST_JWT_SECRET, {
      algorithm: 'HS256',
      subject: userId,
      expiresIn: '-10s',
    });

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `refreshToken=${expired}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });

  it('BE-10: refresh firmado con otro secreto → 401', async () => {
    const { app, userId } = await registerAndGetRefreshToken();
    const foreign = jwt.sign({ type: 'refresh' }, 'otro-secreto-completamente-distinto-de-32-chars!', {
      algorithm: 'HS256',
      subject: userId,
      expiresIn: '7d',
    });

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `refreshToken=${foreign}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });

  it('BE-10: refresh válido de un usuario inexistente → 401', async () => {
    const { app } = await registerAndGetRefreshToken();
    const ghost = jwt.sign({ type: 'refresh' }, TEST_JWT_SECRET, {
      algorithm: 'HS256',
      subject: 'mock-user-inexistente',
      expiresIn: '7d',
    });

    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173')
      .set('Cookie', `refreshToken=${ghost}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });
});
