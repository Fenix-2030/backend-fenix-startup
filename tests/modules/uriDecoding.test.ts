import request from 'supertest';
import { createTestApp } from '../helpers/authTestUtils';
import { __resetMockPrisma } from '../helpers/prismaMock';
import { bearer } from '../helpers/teamsTestUtils';

/**
 * SCRUM-44 D1: un id con percent-encoding inválido hace que el router de
 * Express falle al decodificar el parámetro (URIError con status 400). Antes
 * el errorHandler lo convertía en 500; ahora responde 400 JSON con mensaje fijo.
 */
describe('ids con percent-encoding inválido (SCRUM-44 D1)', () => {
  const app = createTestApp();
  const auth = bearer({ id: 'mock-user-1', email: 'capitan@fenix.app' });

  beforeEach(() => {
    __resetMockPrisma();
  });

  it.each([
    ['get', '/api/teams/%E0%A4%A'],
    ['patch', '/api/teams/%zz'],
    ['delete', '/api/teams/team-1/members/%E0%A4%A'],
    ['get', '/api/venues/%E0%A4%A'],
    ['get', '/api/matches/%E0%A4%A'],
    ['post', '/api/matches/%E0%A4%A/accept'],
  ] as const)('%s %s responde 400 JSON, no 500', async (method, path) => {
    const res = await request(app)[method](path).set('Authorization', auth);
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body).toEqual({ status: 'error', message: 'Parámetro de URL inválido' });
  });

  it('un id bien codificado pero que no cumple el patrón sigue respondiendo 400 de validación', async () => {
    const res = await request(app).get('/api/teams/%20').set('Authorization', auth);
    expect(res.status).toBe(400);
    expect(res.body.message).not.toBe('Parámetro de URL inválido');
  });
});
