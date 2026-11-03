import { clock } from '../../utils/clock';
import { ApiError } from '../../utils/httpError';
import { CANCELLABLE_STATUSES, MATCH_SIDES, type MatchSide, type MatchStatus } from './validation';

/**
 * Serialización REAL de partidos — shapes del wire-contract de SCRUM-17 con el
 * delta ADITIVO de SCRUM-39 (match-path):
 *   MatchTeamView:  { id, name, sport, logoUrl, side }   // side: 'proponente'|'rival'|null (null = legado)
 *   MatchVenueView: { id, name, address, city }
 *   MatchViewer:    { isOwner, myTeamSide, canAccept, canReject, canCancel }
 *   MatchSummary:   { id, sport, status, startAt, endAt, venue, teams, ownerId, createdAt, viewer }
 *   MatchDetail:    { id, sport, status, startAt, endAt, createdAt, updatedAt,
 *                     venue, teams, ownerId, owner: { id, name }, viewer }
 * SCRUM-42: el detalle ya NO expone `owner.email` (ningún shape de
 * /api/matches expone emails). `canAccept/canReject` son false para el owner.
 * `teams` se ordena determinísticamente: proponente, rival, legado (por id).
 * Fechas en ISO 8601 UTC. `User.nombre` se serializa como `name`. NUNCA se
 * expone `passwordHash` ni datos de usuarios ajenos.
 * `viewer` es una PISTA para la UI: el servidor sigue siendo la autoridad.
 * SCRUM-95: `canAccept/canReject` son false cuando `startAt <= now`.
 */
export interface MatchTeamView {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  side: MatchSide | null;
}

export interface MatchVenueView {
  id: string;
  name: string;
  address: string;
  city: string;
}

export interface MatchViewerView {
  isOwner: boolean;
  myTeamSide: MatchSide | null;
  canAccept: boolean;
  canReject: boolean;
  canCancel: boolean;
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
  viewer: MatchViewerView;
}

export interface MatchOwnerView {
  id: string;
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
  ownerId: string;
  owner: MatchOwnerView;
  viewer: MatchViewerView;
}

export interface MatchTeamRow {
  matchId: string;
  teamId: string;
  side?: string | null;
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

/** Membresía del usuario actual en un equipo del partido (para `viewer`). */
export interface ViewerMembershipRow {
  teamId: string;
  role: string;
}

/** Normaliza el token persistido: cualquier valor fuera del enum se trata como legado (null). */
export function toMatchSide(raw: string | null | undefined): MatchSide | null {
  return typeof raw === 'string' && MATCH_SIDES.includes(raw as MatchSide) ? (raw as MatchSide) : null;
}

function sideRank(side: MatchSide | null): number {
  if (side === 'proponente') return 0;
  if (side === 'rival') return 1;
  return 2;
}

/** Enlace del equipo con el lado dado (`undefined` si no existe — p. ej. legado). */
export function findTeamBySide(match: MatchRow, side: MatchSide): MatchTeamRow | undefined {
  return (match.teams ?? []).find((t) => toMatchSide(t.side) === side);
}

/**
 * ¿El usuario es capitán del equipo con `side='rival'`? El rival se identifica
 * por el lado PERSISTIDO, nunca deduciéndolo de la capitanía actual.
 */
export function isRivalCaptain(match: MatchRow, memberships: ViewerMembershipRow[]): boolean {
  const rival = findTeamBySide(match, 'rival');
  if (!rival) {
    return false;
  }
  return memberships.some((m) => m.teamId === rival.teamId && m.role === 'capitan');
}

/**
 * SCRUM-95: un desafío ya no se puede responder desde su hora de inicio
 * (inclusive: `startAt == now` cuenta como vencido). Es la misma regla que
 * aplica el `where` de la escritura (`startAt > now`); SCRUM-19 la reutiliza
 * al cancelar.
 */
export function isMatchResponseExpired(startAt: Date, now: Date): boolean {
  return startAt.getTime() <= now.getTime();
}

/**
 * Bloque `viewer` (SCRUM-39 §8). `memberships` = membresías del usuario actual
 * (cualquier equipo; solo cuentan las de equipos del partido). `now` es
 * inyectable (por defecto `clock.now()`) para tests deterministas.
 */
export function toMatchViewer(
  match: MatchRow,
  userId: string,
  memberships: ViewerMembershipRow[],
  now: Date = clock.now(),
): MatchViewerView {
  const isOwner = match.ownerId === userId;
  const rivalCaptain = isRivalCaptain(match, memberships);
  const myTeamIds = new Set(memberships.map((m) => m.teamId));
  const proponent = findTeamBySide(match, 'proponente');
  const rival = findTeamBySide(match, 'rival');
  const inProponent = proponent !== undefined && myTeamIds.has(proponent.teamId);
  const inRival = rival !== undefined && myTeamIds.has(rival.teamId);

  let myTeamSide: MatchSide | null = null;
  if (inProponent && inRival) {
    myTeamSide = rivalCaptain ? 'rival' : 'proponente';
  } else if (inRival) {
    myTeamSide = 'rival';
  } else if (inProponent) {
    myTeamSide = 'proponente';
  }

  // SCRUM-42: sin autoaceptación — el owner nunca responde su propia propuesta.
  // SCRUM-95: tampoco se responde un desafío cuya fecha ya llegó.
  const canRespond =
    match.status === 'propuesto' && rivalCaptain && !isOwner && !isMatchResponseExpired(match.startAt, now);
  return {
    isOwner,
    myTeamSide,
    canAccept: canRespond,
    canReject: canRespond,
    canCancel: isOwner && CANCELLABLE_STATUSES.includes(match.status as MatchStatus),
  };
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
    side: toMatchSide(matchTeam.side),
  };
}

/** Equipos ordenados: proponente, rival y legados (desempate por id). */
export function toMatchTeamViews(teams: MatchTeamRow[] | undefined): MatchTeamView[] {
  return (teams ?? [])
    .map(toMatchTeamView)
    .sort((a, b) => sideRank(a.side) - sideRank(b.side) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function toMatchVenueView(venue: MatchVenueRow | null | undefined): MatchVenueView {
  if (!venue) {
    // Con FK matches → venues un partido siempre tiene cancha; defensivo.
    throw new ApiError(500, 'Inconsistencia de datos: partido sin cancha');
  }
  return { id: venue.id, name: venue.name, address: venue.address, city: venue.city };
}

export function toMatchSummary(match: MatchRow, viewer: MatchViewerView): MatchSummaryView {
  return {
    id: match.id,
    sport: match.sport,
    status: match.status,
    startAt: match.startAt.toISOString(),
    endAt: match.endAt.toISOString(),
    venue: toMatchVenueView(match.venue),
    teams: toMatchTeamViews(match.teams),
    ownerId: match.ownerId,
    createdAt: match.createdAt.toISOString(),
    viewer,
  };
}

export function toMatchDetail(
  match: MatchRow,
  owner: MatchOwnerRow | null | undefined,
  viewer: MatchViewerView,
): MatchDetailView {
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
    teams: toMatchTeamViews(match.teams),
    ownerId: match.ownerId,
    owner: { id: owner.id, name: owner.nombre },
    viewer,
  };
}
