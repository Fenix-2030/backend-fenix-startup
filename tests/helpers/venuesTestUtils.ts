import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from './teamsTestUtils';

export { bearer, createTestApp, seedUser };
export type { TestUser };

/** Crea una cancha vía API como el usuario dado (espera 201) y devuelve el VenueDetail. */
export async function createVenueViaApi(
  app: Express,
  user: TestUser,
  body: {
    name: string;
    sports: string[];
    address: string;
    city: string;
    lat?: number | null;
    lng?: number | null;
    photos?: string[];
    comunaId: string;
  },
): Promise<Record<string, unknown>> {
  const res: Response = await request(app)
    .post('/api/venues')
    .set('Authorization', bearer(user))
    .send(body);
  expect(res.status).toBe(201);
  return res.body.data as Record<string, unknown>;
}
