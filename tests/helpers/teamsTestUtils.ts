import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { signAccessToken } from '../../src/modules/auth/jwt';
import { createTestApp, TEST_JWT_SECRET } from './authTestUtils';
import { __seedUser, type StoredUser } from './prismaMock';

export { createTestApp };

export interface TestUser {
  id: string;
  email: string;
  nombre: string;
}

/** Siembra un usuario registrado directamente en el mock (sin bcrypt). */
export async function seedUser(email: string, nombre: string): Promise<TestUser> {
  const user: StoredUser = await __seedUser({ email, nombre });
  return { id: user.id, email: user.email, nombre: user.nombre };
}

/** Firma un access token REAL (producción) para el usuario dado. */
export function accessTokenFor(user: { id: string; email: string }): string {
  return signAccessToken({ userId: user.id, email: user.email }, TEST_JWT_SECRET);
}

export function bearer(user: { id: string; email: string }): string {
  return `Bearer ${accessTokenFor(user)}`;
}

/** Crea un equipo vía API como el usuario dado (espera 201) y devuelve el TeamDetail. */
export async function createTeamViaApi(
  app: Express,
  user: TestUser,
  body: { name: string; sport: string; logoUrl?: string | null },
): Promise<Record<string, unknown>> {
  const res: Response = await request(app)
    .post('/api/teams')
    .set('Authorization', bearer(user))
    .send(body);
  expect(res.status).toBe(201);
  return res.body.data as Record<string, unknown>;
}

/** Agrega un miembro vía API como el capitán (espera 201) y devuelve el MemberView. */
export async function addMemberViaApi(
  app: Express,
  captain: TestUser,
  teamId: string,
  email: string,
): Promise<Record<string, unknown>> {
  const res: Response = await request(app)
    .post(`/api/teams/${teamId}/members`)
    .set('Authorization', bearer(captain))
    .send({ email });
  expect(res.status).toBe(201);
  return res.body.data as Record<string, unknown>;
}
