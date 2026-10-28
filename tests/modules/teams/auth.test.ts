import jwt from 'jsonwebtoken';
import request from 'supertest';
import { signAccessToken, signRefreshToken } from '../../../src/modules/auth/jwt';
import { createTestApp, TEST_JWT_SECRET } from '../../helpers/authTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

type Method = 'get' | 'post' | 'patch' | 'delete';

interface EndpointCase {
  method: Method;
  path: string;
  body?: Record<string, unknown>;
}

const ENDPOINTS: EndpointCase[] = [
  { method: 'post', path: '/api/teams', body: { name: 'X', sport: 'futbol' } },
  { method: 'get', path: '/api/teams' },
  { method: 'get', path: '/api/teams/team-1' },
  { method: 'patch', path: '/api/teams/team-1', body: { name: 'X' } },
  { method: 'delete', path: '/api/teams/team-1' },
  { method: 'post', path: '/api/teams/team-1/members', body: { email: 'x@y.co' } },
  { method: 'patch', path: '/api/teams/team-1/members/user-1', body: { role: 'capitan' } },
  { method: 'delete', path: '/api/teams/team-1/members/user-1' },
];

function call(app: ReturnType<typeof createTestApp>, endpoint: EndpointCase, auth?: string) {
  let req = request(app)[endpoint.method](endpoint.path);
  if (auth !== undefined) {
    req = req.set('Authorization', auth);
  }
  return endpoint.body !== undefined ? req.send(endpoint.body) : req;
}

const EXPIRED_TOKEN = jwt.sign(
  { email: 'capitan@fenix.app', type: 'access' },
  TEST_JWT_SECRET,
  { algorithm: 'HS256', subject: 'mock-user-1', expiresIn: '-1s' },
);

const REFRESH_TYPE_TOKEN = signRefreshToken({ userId: 'mock-user-1' }, TEST_JWT_SECRET);

const WRONG_SECRET_TOKEN = signAccessToken(
  { userId: 'mock-user-1', email: 'capitan@fenix.app' },
  'otro-secreto-completamente-distinto-de-32-caracteres',
);

const MISSING_EMAIL_TOKEN = jwt.sign({ type: 'access' }, TEST_JWT_SECRET, {
  algorithm: 'HS256',
  subject: 'mock-user-1',
  expiresIn: '15m',
});

const INVALID_AUTH_CASES: { desc: string; auth: string | undefined }[] = [
  { desc: 'sin header Authorization', auth: undefined },
  { desc: 'header sin esquema Bearer', auth: 'Token abc123' },
  { desc: 'Bearer con token vacío', auth: 'Bearer    ' },
  { desc: 'token basura (firma inválida)', auth: 'Bearer basura.invalida.token' },
  { desc: 'token expirado', auth: `Bearer ${EXPIRED_TOKEN}` },
  { desc: 'refresh token usado como access (type incorrecto)', auth: `Bearer ${REFRESH_TYPE_TOKEN}` },
  { desc: 'token firmado con otro secreto', auth: `Bearer ${WRONG_SECRET_TOKEN}` },
  { desc: 'access token sin claim email', auth: `Bearer ${MISSING_EMAIL_TOKEN}` },
];

describe('AC-10: todos los endpoints de /api/teams exigen access token válido', () => {
  let app: ReturnType<typeof createTestApp>;

  beforeEach(() => {
    __resetMockPrisma();
    app = createTestApp();
  });

  it.each(ENDPOINTS.map((e) => [`${e.method.toUpperCase()} ${e.path}`, e] as const))(
    '401 sin token — %s',
    async (_label, endpoint) => {
      const res = await call(app, endpoint);

      expect(res.status).toBe(401);
      expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
    },
  );

  it.each(
    ENDPOINTS.flatMap((endpoint) =>
      INVALID_AUTH_CASES.map(
        (invalidCase) =>
          [
            `${endpoint.method.toUpperCase()} ${endpoint.path} · ${invalidCase.desc}`,
            endpoint,
            invalidCase.auth,
          ] as const,
      ),
    ),
  )('401 con token inválido — %s', async (_label, endpoint, auth) => {
    const res = await call(app, endpoint, auth);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });
});
