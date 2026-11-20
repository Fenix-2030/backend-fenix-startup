import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from './teamsTestUtils';
import {
  __seedMatch,
  __seedMatchTeam,
  __seedTeam,
  __seedTeamMember,
  __seedVenue,
  type StoredMatch,
} from './prismaMock';
import { clock } from '../../src/utils/clock';

export { bearer, createTestApp, seedUser };
export type { TestUser };

/** Fechas lejanas: los ACs piden `startAt` en el futuro (regla dependiente del reloj). */
export const FUTURE_START = '2030-01-15T18:00:00.000Z';
export const FUTURE_END = '2030-01-15T19:00:00.000Z';

/**
 * SCRUM-93: `startAt` ≤ now + 365 d al crear. Las suites que proponen por API
 * con las fechas fijas de arriba congelan `clock.now()` en este instante
 * (< 365 d antes de FUTURE_START); restaurar con `jest.restoreAllMocks()`.
 */
export const MATCHES_TEST_NOW = new Date('2029-10-20T12:00:00.000Z');

export function freezeMatchesClock(at: Date = MATCHES_TEST_NOW): jest.SpyInstance<Date, []> {
  return jest.spyOn(clock, 'now').mockReturnValue(at);
}

/** Equipos y cancha de una propuesta A (proponente) → B (rival). */
export interface ProposalScenario {
  venueId: string;
  proposerTeamId: string;
  rivalTeamId: string;
}

/**
 * Actores estándar (SCRUM-39):
 *   proposer       U: capitán de A (y owner de los partidos que crea)
 *   proposerPlayer    jugador de A
 *   rivalCaptain   R: capitán de B
 *   rivalPlayer    J: jugador de B
 *   outsider          sin relación con A ni B
 */
export interface ProposalActors {
  proposer: TestUser;
  proposerPlayer: TestUser;
  rivalCaptain: TestUser;
  rivalPlayer: TestUser;
  outsider: TestUser;
}

export interface ProposalWorld {
  actors: ProposalActors;
  scenario: ProposalScenario;
}

/** Siembra usuarios + cancha (admite el deporte) + equipos A y B del mismo deporte. */
export async function seedProposalWorld(sport = 'futbol'): Promise<ProposalWorld> {
  const proposer = await seedUser('capitan.a@fenix.app', 'Capitán A');
  const proposerPlayer = await seedUser('jugador.a@fenix.app', 'Jugador A');
  const rivalCaptain = await seedUser('capitan.b@fenix.app', 'Capitán B');
  const rivalPlayer = await seedUser('jugador.b@fenix.app', 'Jugador B');
  const outsider = await seedUser('ajeno@fenix.app', 'Ajeno Total');

  const venue = __seedVenue({
    name: 'Cancha Central',
    sports: [sport],
    address: 'Av. Siempre Viva 742',
    city: 'Córdoba',
    ownerId: outsider.id,
  });
  const teamA = __seedTeam({ name: 'Los Pumas', sport });
  __seedTeamMember({ teamId: teamA.id, userId: proposer.id, role: 'capitan' });
  __seedTeamMember({ teamId: teamA.id, userId: proposerPlayer.id, role: 'jugador' });
  const teamB = __seedTeam({ name: 'Los Tigres', sport });
  __seedTeamMember({ teamId: teamB.id, userId: rivalCaptain.id, role: 'capitan' });
  __seedTeamMember({ teamId: teamB.id, userId: rivalPlayer.id, role: 'jugador' });

  return {
    actors: { proposer, proposerPlayer, rivalCaptain, rivalPlayer, outsider },
    scenario: { venueId: venue.id, proposerTeamId: teamA.id, rivalTeamId: teamB.id },
  };
}

/** Body válido de POST /matches para el escenario (con overrides opcionales). */
export function proposalBody(
  scenario: ProposalScenario,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    sport: 'futbol',
    venueId: scenario.venueId,
    startAt: FUTURE_START,
    endAt: FUTURE_END,
    proposerTeamId: scenario.proposerTeamId,
    rivalTeamId: scenario.rivalTeamId,
    ...overrides,
  };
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

/**
 * Siembra un partido con lados persistidos (proponente/rival) directo en el
 * mock, en el estado pedido. `rivalTeamId` permite apuntar a otro equipo.
 */
export function seedSidedMatch(
  scenario: ProposalScenario,
  ownerId: string,
  options: { status?: string; startAt?: Date; rivalTeamId?: string; proposerTeamId?: string } = {},
): StoredMatch {
  const startAt = options.startAt ?? new Date(FUTURE_START);
  const match = __seedMatch({
    venueId: scenario.venueId,
    ownerId,
    status: options.status ?? 'propuesto',
    startAt,
    endAt: new Date(startAt.getTime() + 60 * 60 * 1000),
  });
  __seedMatchTeam({ matchId: match.id, teamId: options.proposerTeamId ?? scenario.proposerTeamId, side: 'proponente' });
  __seedMatchTeam({ matchId: match.id, teamId: options.rivalTeamId ?? scenario.rivalTeamId, side: 'rival' });
  return match;
}

/** Siembra un partido LEGADO (SCRUM-17): enlaces match_teams con side NULL. */
export function seedLegacyMatch(
  scenario: ProposalScenario,
  ownerId: string,
  options: { status?: string; startAt?: Date } = {},
): StoredMatch {
  const match = __seedMatch({
    venueId: scenario.venueId,
    ownerId,
    status: options.status ?? 'propuesto',
    startAt: options.startAt,
  });
  __seedMatchTeam({ matchId: match.id, teamId: scenario.proposerTeamId });
  __seedMatchTeam({ matchId: match.id, teamId: scenario.rivalTeamId });
  return match;
}
