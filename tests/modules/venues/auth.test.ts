import jwt from 'jsonwebtoken';
import request from 'supertest';
import { createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { TEST_JWT_SECRET } from '../../helpers/authTestUtils';
import { __resetMockPrisma, __seedVenue } from '../../helpers/prismaMock';

const INVALID_SESSION = { status: 'error', message: 'Sesión inválida o expirada' };

const EXPIRED_TOKEN = jwt.sign(
  { email: 'owner@fenix.app', type: 'access' },
  TEST_JWT_SECRET,
  { algorithm: 'HS256', subject: 'mock-user-1', expiresIn: '-1s' },
);

const TAMPERED_TOKEN = jwt.sign(
  { email: 'owner@fenix.app', type: 'access' },
  'otro-secreto-distinto-al-de-la-app',
  { algorithm: 'HS256', subject: 'mock-user-1', expiresIn: '15m' },
);

describe('Autenticación de /api/venues (SCRUM-16, AC-07)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
    __seedVenue({ id: 'venue-a', name: 'Cancha A', ownerId: owner.id });
  });

  const endpoints: { label: string; method: 'get' | 'post' | 'patch' | 'delete'; path: string }[] = [
    { label: 'POST /api/venues', method: 'post', path: '/api/venues' },
    { label: 'GET /api/venues', method: 'get', path: '/api/venues' },
    { label: 'GET /api/venues/:id', method: 'get', path: '/api/venues/venue-a' },
    { label: 'PATCH /api/venues/:id', method: 'patch', path: '/api/venues/venue-a' },
    { label: 'DELETE /api/venues/:id', method: 'delete', path: '/api/venues/venue-a' },
  ];

  it.each(endpoints)('AC-07: 401 estándar SIN token — %s', async ({ method, path }) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(INVALID_SESSION);
  });

  it.each([
    { label: 'token expirado', auth: `Bearer ${EXPIRED_TOKEN}` },
    { label: 'token mal firmado', auth: `Bearer ${TAMPERED_TOKEN}` },
    { label: 'token basura', auth: 'Bearer not-a-jwt' },
    { label: 'header malformado (sin Bearer)', auth: 'no-bearer-here' },
    { label: 'Bearer vacío', auth: 'Bearer ' },
  ])('AC-07: 401 con access token inválido — %s', async ({ auth }) => {
    const res = await request(app).get('/api/venues/venue-a').set('Authorization', auth);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(INVALID_SESSION);
  });

  it('AC-07: un refresh token NO sirve como access (fail-closed)', async () => {
    const refresh = jwt.sign({ type: 'refresh' }, TEST_JWT_SECRET, {
      algorithm: 'HS256',
      subject: owner.id,
      expiresIn: '7d',
    });
    const res = await request(app)
      .get('/api/venues/venue-a')
      .set('Authorization', `Bearer ${refresh}`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual(INVALID_SESSION);
  });
});
