import { ApiError } from '../../utils/httpError';

/**
 * Serialización REAL de partidos — shapes EXACTOS del wire-contract congelado
 * en SCRUM-17 (match-path):
 *   MatchTeamView:  { id, name, sport, logoUrl }        // equipo resumido
 *   MatchVenueView: { id, name, address, city }         // cancha resumida
 *   MatchSummary:   { id, sport, status, startAt, endAt, venue, teams, ownerId, createdAt }
 *   MatchDetail:    { id, sport, status, startAt, endAt, createdAt, updatedAt,
 *                     venue, teams, owner: { id, email, name } }
 * Fechas en ISO 8601 UTC (toISOString). El campo de BD `User.nombre` se
 * serializa como `name` (convención wire real de SCRUM-15). NUNCA se expone
 * `passwordHash` ni datos de usuarios ajenos.
 */
export interface MatchTeamView {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
}

export interface MatchVenueView {
  id: string;
  name: string;
  address: string;
  city: string;
}

export interface MatchSummaryView {
  id: string;
  sport: string;
  status: string;
  startAt: string;
  endAt: string;
  venue: MatchVenueView;
  teams: MatchTeamView[];
  ownerId: string;
  createdAt: string;
}

export interface MatchOwnerView {
  id: string;
  email: string;
  name: string;
}

export interface MatchDetailView {
  id: string;
  sport: string;
  status: string;
  startAt: string;
  endAt: string;
  createdAt: string;
  updatedAt: string;
  venue: MatchVenueView;
  teams: MatchTeamView[];
  /** AC-01 exige `ownerId` en la respuesta; owner.id ya lo expone igual. */
  ownerId: string;
  owner: MatchOwnerView;
}

export interface MatchTeamRow {
  matchId: string;
  teamId: string;
  team?: MatchTeamDataRow | null;
}

export interface MatchTeamDataRow {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
}

export interface MatchVenueRow {
  id: string;
  name: string;
  address: string;
  city: string;
}

export interface MatchOwnerRow {
  id: string;
  email: string;
  nombre: string;
}

export interface MatchRow {
  id: string;
  sport: string;
  venueId: string;
  startAt: Date;
  endAt: Date;
  status: string;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
  venue?: MatchVenueRow | null;
  teams?: MatchTeamRow[];
}

export function toMatchTeamView(matchTeam: MatchTeamRow): MatchTeamView {
  if (!matchTeam.team) {
    // Con FK match_teams → Team un enlace siempre tiene equipo; esto es solo
    // defensivo ante inconsistencia de datos (nunca ante request válido).
    throw new ApiError(500, 'Inconsistencia de datos: partido con equipo inexistente');
  }
  return {
    id: matchTeam.team.id,
    name: matchTeam.team.name,
    sport: matchTeam.team.sport,
    logoUrl: matchTeam.team.logoUrl,
  };
}

export function toMatchVenueView(venue: MatchVenueRow | null | undefined): MatchVenueView {
  if (!venue) {
    // Con FK matches → venues un partido siempre tiene cancha; defensivo.
    throw new ApiError(500, 'Inconsistencia de datos: partido sin cancha');
  }
  return { id: venue.id, name: venue.name, address: venue.address, city: venue.city };
}

export function toMatchSummary(match: MatchRow): MatchSummaryView {
  return {
    id: match.id,
    sport: match.sport,
    status: match.status,
    startAt: match.startAt.toISOString(),
    endAt: match.endAt.toISOString(),
    venue: toMatchVenueView(match.venue),
    teams: (match.teams ?? []).map(toMatchTeamView),
    ownerId: match.ownerId,
    createdAt: match.createdAt.toISOString(),
  };
}

export function toMatchDetail(match: MatchRow, owner: MatchOwnerRow | null | undefined): MatchDetailView {
  if (!owner) {
    // Con FK matches → users un partido siempre tiene owner; defensivo.
    throw new ApiError(500, 'Inconsistencia de datos: partido sin dueño');
  }
  return {
    id: match.id,
    sport: match.sport,
    status: match.status,
    startAt: match.startAt.toISOString(),
    endAt: match.endAt.toISOString(),
    createdAt: match.createdAt.toISOString(),
    updatedAt: match.updatedAt.toISOString(),
    venue: toMatchVenueView(match.venue),
    teams: (match.teams ?? []).map(toMatchTeamView),
    ownerId: match.ownerId,
    owner: { id: owner.id, email: owner.email, name: owner.nombre },
  };
}
