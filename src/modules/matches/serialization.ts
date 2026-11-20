import { clock } from '../../utils/clock';
import { ApiError } from '../../utils/httpError';
import { toComunaView, type ComunaRow, type ComunaView } from '../comunas/serialization';
import { toVenuePriceView, type VenuePriceView } from '../venues/serialization';
import type { ClosureView } from './closure';
import { CANCELLABLE_STATUSES, MATCH_SIDES, type MatchSide } from './validation';

/**
 * Serialización REAL de partidos — shapes del wire-contract de SCRUM-17 con el
 * delta ADITIVO de SCRUM-39 (match-path):
 *   MatchTeamView:  { id, name, sport, logoUrl, side }   // side: 'proponente'|'rival'|null (null = legado)
 *   MatchVenueView: { id, name, address, city, comuna }  // comuna: ComunaView | null (SCRUM-123)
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
 * SCRUM-19 (aditivo): `MatchDetail.cancellation` = null | { byTeamSide, at, late }
 *   (sin el id de quien canceló); `canCancel` sale de `canCancelMatch`, la
 *   misma regla que aplica el servicio (owner en propuesto|confirmado, capitán
 *   actual del rival solo en confirmado, nunca desde la hora de inicio).
 * SCRUM-123 (aditivo): `MatchVenueView.comuna` = `{ id, nombre }` de la comuna
 *   de la cancha, o `null` si la cancha no tiene comuna (previa a SCRUM-47).
 *   Se resuelve en el mismo include (`venue: { include: { comuna: true } }`).
 * SCRUM-197 (aditivo): `MatchDetail.closure` = null | Closure (ver closure.ts);
 *   `status` sigue siendo el mismo enum (un partido cerrado sigue 'confirmado')
 *   y `canCancel` es false en un partido cerrado.
 * SCRUM-199 (aditivo, pedido por el code-review de SCRUM-197): `MatchSummary.closure`
 *   = null | Closure, con el MISMO formato y la MISMA semántica relativa a quien
 *   consulta que el detalle. Los reportes de toda la página salen de UNA consulta.
 * SCRUM-222 (aditivo): `MatchVenueView.price` = `{ perHour, format, note }` o
 *   `null` si la cancha no tiene precio (mismo shape que las vistas de cancha).
 *   Sale de las columnas de la cancha que ya trae el include; sin consultas extra.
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
  comuna: ComunaView | null;
  price: VenuePriceView | null;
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
  /** SCRUM-199: igual que `MatchDetail.closure` (relativo a quien consulta). */
  closure: ClosureView | null;
  /** SCRUM-233: mensaje al capitán rival; `null` si no hay o si quien consulta no es capitán. */
  message: string | null;
}

export interface MatchOwnerView {
  id: string;
  name: string;
}

/** SCRUM-19: registro de la cancelación (solo en MatchDetail). */
export interface MatchCancellationView {
  byTeamSide: MatchSide;
  at: string;
  late: boolean;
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
  cancellation: MatchCancellationView | null;
  /** SCRUM-197: cierre relativo a quien consulta; null si no está confirmado o aún no termina. */
  closure: ClosureView | null;
  /** SCRUM-233: mensaje al capitán rival; `null` si no hay o si quien consulta no es capitán. */
  message: string | null;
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

/** Cancha con la comuna incluida (`venue: { include: { comuna: true } }`, SCRUM-123). */
export interface MatchVenueRow {
  id: string;
  name: string;
  address: string;
  city: string;
  comunaId: string | null;
  comuna?: ComunaRow | null;
  /**
   * SCRUM-222: columnas de precio de la cancha. El include de siempre
   * (`venue: { include: { comuna: true } }`) las trae todas. Opcionales en el tipo
   * para no romper filas armadas a mano en otras tarjetas en paralelo: si faltan,
   * la vista sale sin precio (`price: null`).
   */
  pricePerHour?: number | null;
  priceFormat?: string | null;
  priceNote?: string | null;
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
  /** SCRUM-19: registro de cancelación (opcional en filas de tests/legados). */
  cancelledAt?: Date | null;
  cancelledById?: string | null;
  lateCancellation?: boolean;
  /** SCRUM-197: cierre (opcional en filas de tests/legados). null = sin cerrar. */
  closureStatus?: string | null;
  resultHome?: number | null;
  resultAway?: number | null;
  closedAt?: Date | null;
  /** SCRUM-233: mensaje al capitán rival (opcional en filas de tests/legados). */
  message?: string | null;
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

/** SCRUM-19: anticipación mínima para que cancelar un confirmado NO sea tardío. */
export const LATE_CANCELLATION_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * SCRUM-19: en qué calidad puede cancelar el usuario. El owner actúa como
 * owner aunque también sea capitán del rival; el capitán del rival se
 * identifica por el `side` persistido (un legado no tiene rival).
 */
export type CancelActor = 'owner' | 'rivalCaptain';

export function cancelActorOf(
  match: MatchRow,
  userId: string,
  memberships: ViewerMembershipRow[],
): CancelActor | null {
  if (match.ownerId === userId) {
    return 'owner';
  }
  return isRivalCaptain(match, memberships) ? 'rivalCaptain' : null;
}

/** Estados desde los que cada actor cancela (el rival rechaza un propuesto, no lo cancela). */
const CANCELLABLE_BY: Record<CancelActor, readonly string[]> = {
  owner: CANCELLABLE_STATUSES,
  rivalCaptain: ['confirmado'],
};

/**
 * SCRUM-19: ¿esta cancelación CAMBIARÍA el estado? Única regla para
 * `viewer.canCancel` y el servicio. Desde la hora de inicio (inclusive) no se
 * cancela (DECISIÓN del founder 2026-11-04); un `cancelado` da false (el
 * DELETE es idempotente, pero no hay nada que cancelar).
 * SCRUM-197: un partido cerrado (con resultado) nunca se cancela.
 */
export function canCancelMatch(
  match: Pick<MatchRow, 'status' | 'startAt' | 'closureStatus'>,
  actor: CancelActor | null,
  now: Date,
): boolean {
  if (actor === null || isMatchResponseExpired(match.startAt, now)) {
    return false;
  }
  if (match.closureStatus !== null && match.closureStatus !== undefined) {
    return false;
  }
  return CANCELLABLE_BY[actor].includes(match.status);
}

/**
 * SCRUM-19: cancelar un CONFIRMADO con menos de 24 h para el inicio es tardío
 * (exactamente 24 h no lo es). Diferencia absoluta en ms: no depende de la
 * zona horaria ni de cambios de horario de verano.
 */
export function isLateCancellation(status: string, startAt: Date, now: Date): boolean {
  return status === 'confirmado' && startAt.getTime() - now.getTime() < LATE_CANCELLATION_WINDOW_MS;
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
    canCancel: canCancelMatch(match, cancelActorOf(match, userId, memberships), now),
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

/**
 * SCRUM-19: `null` salvo en un cancelado con registro (los legados no lo
 * tienen). `byTeamSide` = proponente si canceló el owner; si no, rival.
 */
export function toMatchCancellationView(match: MatchRow): MatchCancellationView | null {
  if (match.status !== 'cancelado' || !match.cancelledAt) {
    return null;
  }
  return {
    byTeamSide: match.cancelledById === match.ownerId ? 'proponente' : 'rival',
    at: match.cancelledAt.toISOString(),
    late: match.lateCancellation === true,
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
  return {
    id: venue.id,
    name: venue.name,
    address: venue.address,
    city: venue.city,
    comuna: matchVenueComuna(venue),
    price: toVenuePriceView({
      pricePerHour: venue.pricePerHour ?? null,
      priceFormat: venue.priceFormat ?? null,
      priceNote: venue.priceNote ?? null,
    }),
  };
}

/**
 * SCRUM-123: comuna de la cancha del partido. Mismo criterio defensivo que
 * venues/serialization: si hay `comunaId` pero no vino la relación (include
 * olvidado o inconsistencia) → 500, nunca un `null` silencioso.
 */
function matchVenueComuna(venue: MatchVenueRow): ComunaView | null {
  if (venue.comunaId === null) {
    return null;
  }
  if (!venue.comuna) {
    throw new ApiError(500, 'Inconsistencia de datos: cancha sin comuna');
  }
  return toComunaView(venue.comuna);
}

/**
 * SCRUM-233: el mensaje es de capitán a capitán. Lo ve quien lo escribió (el
 * owner) y quien HOY capitanea cualquiera de los dos equipos del partido; para
 * el resto de los participantes es `null`, igual que si no existiera.
 */
export function toMatchMessage(match: MatchRow, userId: string, memberships: ViewerMembershipRow[]): string | null {
  if (typeof match.message !== 'string' || match.message === '') {
    return null;
  }
  if (match.ownerId === userId) {
    return match.message;
  }
  const teamIds = new Set((match.teams ?? []).map((team) => team.teamId));
  const isCaptain = memberships.some((m) => m.role === 'capitan' && teamIds.has(m.teamId));
  return isCaptain ? match.message : null;
}

export function toMatchSummary(
  match: MatchRow,
  viewer: MatchViewerView,
  closure: ClosureView | null = null,
  message: string | null = null,
): MatchSummaryView {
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
    closure,
    message,
  };
}

export function toMatchDetail(
  match: MatchRow,
  owner: MatchOwnerRow | null | undefined,
  viewer: MatchViewerView,
  closure: ClosureView | null = null,
  message: string | null = null,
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
    cancellation: toMatchCancellationView(match),
    closure,
    message,
  };
}
