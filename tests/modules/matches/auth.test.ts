import type { Express } from 'express';
import request from 'supertest';
import { createTestApp, seedUser, type TestUser } from '../../helpers/matchesTestUtils';
import { __resetMockPrisma, __seedMatch, __seedVenue } from '../../helpers/prismaMock';

type Method = 'post' | 'get' | 'patch' | 'delete';

/** Construye el request de supertest para el método dado (fail-closed en default). */
function sendRequest(app: Express, method: Method, url: string): request.Test {
  switch (method) {
    case 'post':
      return request(app).post(url);
    case 'patch':
      return request(app).patch(url);
    case 'delete':
      return request(app).delete(url);
    case 'get':
      return request(app).get(url);
    default:
      throw new Error(`Método no soportado: ${method}`);
  }
}

/**
 * AC-08 (SCRUM-17) + SCRUM-39: los endpoints de /api/matches (POST, GET,
 * GET/:id, POST/:id/accept, POST/:id/reject, DELETE/:id) exigen access token
 * válido y responden el MISMO 401 fail-closed (sin distinguir causas).
 */
describe('Autenticación de /api/matches (SCRUM-17 AC-08, SCRUM-39)', () => {
  let app: ReturnType<typeof createTestApp>;
  let user: TestUser;
  let matchId: string;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    user = await seedUser('owner@fenix.app', 'Owner Partido');
    const venue = __seedVenue({ name: 'Cancha', ownerId: user.id });
    const match = __seedMatch({ venueId: venue.id, ownerId: user.id });
    matchId = match.id;
  });

  it.each([
    { desc: 'POST /api/matches', method: 'post', path: '/api/matches', body: { sport: 'futbol' } },
    { desc: 'GET /api/matches', method: 'get', path: '/api/matches', body: undefined },
    { desc: 'GET /api/matches/:id', method: 'get', path: '/api/matches/{id}', body: undefined },
    { desc: 'POST /api/matches/:id/accept', method: 'post', path: '/api/matches/{id}/accept', body: undefined },
    { desc: 'POST /api/matches/:id/reject', method: 'post', path: '/api/matches/{id}/reject', body: undefined },
    { desc: 'DELETE /api/matches/:id', method: 'delete', path: '/api/matches/{id}', body: undefined },
  ])('AC-08: sin token, $desc responde 401', async ({ method, path, body }) => {
    const url = path.replace('{id}', matchId);
    const res = await sendRequest(app, method as Method, url).send(body);

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });

  it('PATCH sin token sigue respondiendo 401 (el requireAuth del router corre antes del 404)', async () => {
    const res = await request(app).patch(`/api/matches/${matchId}`).send({ status: 'confirmado' });

    expect(res.status).toBe(401);
  });

  it('AC-08: token malformado (no Bearer) responde 401', async () => {
    const res = await request(app).get('/api/matches').set('Authorization', 'Basic abc123');

    expect(res.status).toBe(401);
  });

  it('AC-08: token firmado con otro secreto responde 401', async () => {
    const res = await request(app)
      .get('/api/matches')
      .set('Authorization', 'Bearer token.firmado.por-otro-secreto');

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
  });
});
