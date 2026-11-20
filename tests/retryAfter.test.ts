import request from 'supertest';
import { SERVICE_BUSY_RETRY_AFTER_S } from '../src/config/transactions';
import { SERVICE_BUSY_MESSAGE } from '../src/utils/prismaErrors';
import { GOOGLE_UNAVAILABLE_MESSAGE } from '../src/modules/auth/routes';
import { bearer, createTeamViaApi, createTestApp, seedUser, type TestUser } from './helpers/teamsTestUtils';
import { __resetMockPrisma, prisma } from './helpers/prismaMock';

/**
 * SCRUM-152: todo 503 SERVICE_BUSY (P2028, lock timeout 55P03, timeout del
 * pool) lleva `Retry-After: SERVICE_BUSY_RETRY_AFTER_S`; ninguna otra
 * respuesta la lleva, y CORS la expone solo a orígenes permitidos. Supertest
 * sobre `createApp()` (vía createTestApp), con el error inyectado en Prisma.
 */
const ALLOWED_ORIGIN = 'http://localhost:5173';
const OTHER_ORIGIN = 'http://evil.example';

const p2028 = (): Error => Object.assign(new Error('Transaction API error'), { code: 'P2028' });
const poolTimeout = (): Error => new Error('timeout exceeded when trying to connect');
const lockTimeoutRaw = (): Error =>
  Object.assign(new Error('Raw query failed'), {
    code: 'P2010',
    meta: { driverAdapterError: { cause: { originalCode: '55P03' } } },
  });

describe('Retry-After en los 503 SERVICE_BUSY (SCRUM-152)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan152@fenix.app', 'Capitán 152');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const listTeams = (origin?: string): request.Test => {
    const req = request(app).get('/api/teams').set('Authorization', bearer(captain));
    return origin ? req.set('Origin', origin) : req;
  };

  it('la constante es un entero chico (2..5 s)', () => {
    expect(Number.isInteger(SERVICE_BUSY_RETRY_AFTER_S)).toBe(true);
    expect(SERVICE_BUSY_RETRY_AFTER_S).toBeGreaterThanOrEqual(2);
    expect(SERVICE_BUSY_RETRY_AFTER_S).toBeLessThanOrEqual(5);
  });

  it.each([
    ['P2028 (transacción expirada)', p2028],
    ['timeout del pool', poolTimeout],
    ['lock timeout 55P03 en $queryRaw', lockTimeoutRaw],
  ])('AC-2: %s → 503, body de siempre y Retry-After = constante', async (_name, makeError) => {
    jest.spyOn(prisma.teamMember, 'findMany').mockRejectedValueOnce(makeError());

    const res = await listTeams();

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'error', message: SERVICE_BUSY_MESSAGE });
    expect(res.headers['retry-after']).toBe(String(SERVICE_BUSY_RETRY_AFTER_S));
  });

  it('AC-3: Google Sign-In sin configurar → 503 SIN Retry-After', async () => {
    const res = await request(app).post('/api/auth/google').set('Origin', ALLOWED_ORIGIN).send({ credential: 'x'.repeat(40) });

    expect(res.status).toBe(503);
    expect(res.body.message).toBe(GOOGLE_UNAVAILABLE_MESSAGE);
    expect(res.headers['retry-after']).toBeUndefined();
  });

  it('AC-3: 400, 404, 409 y 500 no llevan Retry-After', async () => {
    const team = await createTeamViaApi(app, captain, { name: 'Los 152', sport: 'futbol' });

    const bad = await request(app).post('/api/teams').set('Authorization', bearer(captain)).send({ name: '' });
    expect(bad.status).toBe(400);

    const notFound = await request(app).get('/api/no-existe');
    expect(notFound.status).toBe(404);

    const conflict = await request(app)
      .post(`/api/teams/${team.id as string}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: captain.email });
    expect(conflict.status).toBe(409);

    jest.spyOn(prisma.teamMember, 'findMany').mockRejectedValueOnce(new Error('boom'));
    const boom = await listTeams();
    expect(boom.status).toBe(500);

    for (const res of [bad, notFound, conflict, boom]) {
      expect(res.headers['retry-after']).toBeUndefined();
    }
  });

  it('AC-4: Origin permitido + 503 SERVICE_BUSY → Access-Control-Expose-Headers incluye Retry-After', async () => {
    jest.spyOn(prisma.teamMember, 'findMany').mockRejectedValueOnce(p2028());

    const res = await listTeams(ALLOWED_ORIGIN);

    expect(res.status).toBe(503);
    expect(res.headers['access-control-allow-origin']).toBe(ALLOWED_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['access-control-expose-headers']?.split(/\s*,\s*/)).toContain('Retry-After');
  });

  it('AC-4: Origin NO permitido → CORS igual que antes (sin Allow-Origin ni Expose-Headers)', async () => {
    jest.spyOn(prisma.teamMember, 'findMany').mockRejectedValueOnce(p2028());

    const res = await listTeams(OTHER_ORIGIN);

    expect(res.status).toBe(503);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-expose-headers']).toBeUndefined();
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers.vary).toMatch(/Origin/);
  });

  it('AC-4: sin header Origin → sin Expose-Headers, como antes', async () => {
    const res = await request(app).get('/api/health');

    expect(res.headers['access-control-expose-headers']).toBeUndefined();
  });
});
