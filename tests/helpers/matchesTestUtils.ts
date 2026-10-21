import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from './teamsTestUtils';
import { __seedTeam, __seedTeamMember, __seedVenue } from './prismaMock';

export { bearer, createTestApp, seedUser };
export type { TestUser };

/** Fechas lejanas: los ACs piden `startAt` en el futuro (regla dependiente del reloj). */
export const FUTURE_START = '2030-01-15T18:00:00.000Z';
export const FUTURE_END = '2030-01-15T19:00:00.000Z';

export interface MatchScenario {
  venueId: string;
  teamId: string;
}

/**
 * Escenario base compartido: cancha activa + equipo activo + `user` como
 * miembro (capitán). Devuelve los ids para armar bodies de POST /matches.
 */
export function seedMatchScenario(user: TestUser, teamSport = 'futbol'): MatchScenario {
  const venue = __seedVenue({
    name: 'Cancha Central',
    sports: ['futbol'],
    address: 'Av. Siempre Viva 742',
    city: 'Córdoba',
    ownerId: user.id,
  });
  const team = __seedTeam({ name: 'Los Pumas', sport: teamSport });
  __seedTeamMember({ teamId: team.id, userId: user.id, role: 'capitan' });
  return { venueId: venue.id, teamId: team.id };
}

/** Crea un partido vía API (espera 201) y devuelve el MatchDetail. */
export async function createMatchViaApi(
  app: Express,
  user: TestUser,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res: Response = await request(app)
    .post('/api/matches')
    .set('Authorization', bearer(user))
    .send(body);
  expect(res.status).toBe(201);
  return res.body.data as Record<string, unknown>;
}

/** Body válido de creación listo para usar sobre un MatchScenario. */
export function validMatchBody(scenario: MatchScenario, teamIds: string[]): Record<string, unknown> {
  return {
    sport: 'futbol',
    venueId: scenario.venueId,
    startAt: FUTURE_START,
    endAt: FUTURE_END,
    teamIds,
  };
}
