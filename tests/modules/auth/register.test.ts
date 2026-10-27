import bcrypt from 'bcrypt';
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
import { __resetMockPrisma, __setCreateError, __storedUsers } from '../../helpers/prismaMock';

describe('POST /api/auth/register', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('BE-01: 201 con user serializado, accessToken JWT válido y cookie refresh httpOnly', async () => {
    const res = await request(createTestApp()).post('/api/auth/register').send({
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
      nombre: VALID_NOMBRE,
    });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('success');

    const { user, accessToken } = res.body.data;
    expect(user).toEqual({
      id: expect.any(String),
      email: VALID_EMAIL,
      nombre: VALID_NOMBRE,
      createdAt: '2026-10-20T12:00:00.000Z',
      comunas: [], // SCRUM-45: sin comunaIds → []
    });
    expect(user.passwordHash).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');

    const claims = jwt.verify(accessToken, TEST_JWT_SECRET) as jwt.JwtPayload;
    expect(claims.sub).toBe(user.id);
    expect(claims.email).toBe(VALID_EMAIL);
    expect(claims.type).toBe('access');
    expect(claims.exp! - claims.iat!).toBe(900);

    const cookie = getSetCookieHeader(res);
    expect(cookie).toContain('refreshToken=');
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/Path=\/api\/auth/);
    expect(cookie).toMatch(/Max-Age=604800/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toMatch(/Secure/i);

    const refreshClaims = jwt.verify(
      /refreshToken=([^;]+)/.exec(cookie)![1],
      TEST_JWT_SECRET,
    ) as jwt.JwtPayload;
    expect(refreshClaims.sub).toBe(user.id);
    expect(refreshClaims.type).toBe('refresh');
    expect(refreshClaims.email).toBeUndefined();
  });

  it('BE-02: email ya registrado en distinta capitalización → 409 y no crea otra fila', async () => {
    const app = createTestApp();
    const first = await request(app).post('/api/auth/register').send({
      email: 'Capitan@Fenix.app',
      password: VALID_PASSWORD,
      nombre: VALID_NOMBRE,
    });
    expect(first.status).toBe(201);

    const res = await request(app).post('/api/auth/register').send({
      email: 'CAPITAN@fenix.app ',
      password: 'otra-password-456',
      nombre: 'Otro Nombre',
    });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: 'El email ya está registrado' });
    expect(__storedUsers()).toHaveLength(1);
  });

  it.each([
    {
      desc: 'email malformado',
      body: { email: 'no-es-email', password: VALID_PASSWORD, nombre: VALID_NOMBRE },
      fields: ['email'],
    },
    {
      desc: 'password < 8 chars',
      body: { email: VALID_EMAIL, password: 'corta', nombre: VALID_NOMBRE },
      fields: ['password'],
    },
    {
      desc: 'password > 72 bytes',
      body: { email: VALID_EMAIL, password: 'a'.repeat(73), nombre: VALID_NOMBRE },
      fields: ['password'],
    },
    {
      desc: 'nombre de 1 char',
      body: { email: VALID_EMAIL, password: VALID_PASSWORD, nombre: 'J' },
      fields: ['nombre'],
    },
    {
      desc: 'tipos incorrectos',
      body: { email: 123, password: null, nombre: ['x'] },
      fields: ['email', 'password', 'nombre'],
    },
    {
      desc: 'body vacío',
      body: {},
      fields: ['email', 'password', 'nombre'],
    },
  ])('BE-03: 400 con errors[] por campo — $desc', async ({ body, fields }) => {
    const res = await request(createTestApp()).post('/api/auth/register').send(body);

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.errors).toBeDefined();
    expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual(fields);
    for (const error of res.body.errors) {
      expect(typeof error.message).toBe('string');
      expect(error.message.length).toBeGreaterThan(0);
    }
    expect(__storedUsers()).toHaveLength(0);
  });

  it('BE-04: normaliza email (trim + lowercase) y nombre (trim) al guardar', async () => {
    const res = await request(createTestApp()).post('/api/auth/register').send({
      email: '  CAPITAN@Fenix.APP  ',
      password: VALID_PASSWORD,
      nombre: '   Ana Torres   ',
    });

    expect(res.status).toBe(201);
    expect(res.body.data.user.email).toBe('capitan@fenix.app');
    expect(res.body.data.user.nombre).toBe('Ana Torres');

    const stored = __storedUsers()[0];
    expect(stored.email).toBe('capitan@fenix.app');
    expect(stored.nombre).toBe('Ana Torres');
  });

  it('BE-12: passwordHash no contiene la password en texto plano y bcrypt valida cost 12', async () => {
    const res = await request(createTestApp()).post('/api/auth/register').send({
      email: VALID_EMAIL,
      password: VALID_PASSWORD,
      nombre: VALID_NOMBRE,
    });
    expect(res.status).toBe(201);

    const stored = __storedUsers()[0];
    expect(stored.passwordHash).not.toBe(VALID_PASSWORD);
    expect(stored.passwordHash).not.toContain(VALID_PASSWORD);
    const hash = stored.passwordHash ?? '';
    expect(hash).not.toBe('');
    expect(await bcrypt.compare(VALID_PASSWORD, hash)).toBe(true);
    expect(bcrypt.getRounds(hash)).toBe(12);
  });

  it('en modo prod emite cookie refresh con Secure + SameSite=None', async () => {
    const res = await request(createTestApp({ cookieSecure: true }))
      .post('/api/auth/register')
      .send({ email: VALID_EMAIL, password: VALID_PASSWORD, nombre: VALID_NOMBRE });

    expect(res.status).toBe(201);
    const cookie = getSetCookieHeader(res);
    expect(cookie).toMatch(/Secure/i);
    expect(cookie).toMatch(/SameSite=None/);
    expect(cookie).not.toMatch(/SameSite=Lax/);
  });

  it('error de BD que no es email duplicado → 500 genérico sin detalles internos', async () => {
    __setCreateError(new Error('connection refused (detalle interno)'));
    const originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res = await request(createTestApp()).post('/api/auth/register').send({
        email: VALID_EMAIL,
        password: VALID_PASSWORD,
        nombre: VALID_NOMBRE,
      });

      expect(res.status).toBe(500);
      expect(res.body.status).toBe('error');
      expect(res.body.message).toBe('Internal server error');
      expect(JSON.stringify(res.body)).not.toContain('connection refused');
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });
});
