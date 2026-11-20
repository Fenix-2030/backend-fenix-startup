import { ApiError } from '../../utils/httpError';
import { isMatchResponseExpired } from '../matches/serialization';
import type { CallupResponse, CallupRole } from './validation';

/**
 * SCRUM-226 · Convocatoria del partido: reglas PURAS y serialización con la
 * forma EXACTA de `Callup` (CONTRATO de gestión deportiva, §4):
 *
 *   Callup = {
 *     teamId, teamName, canEdit, closed,
 *     players: [{ userId, name, isCaptain, role, response, respondedAt }],
 *     counts: { titulares, banca, voy, noPuedo, sinResponder },
 *     mine: { role, response } | null,
 *     notConvened: [{ userId, name }] | null     // solo para el capitán
 *   }
 *
 * Sin PII: de otras personas sale SOLO `userId` y `name` (nunca correo; el
 * servicio ni lo lee). `players` se ordena titulares primero y después banca;
 * dentro de cada grupo por nombre (y `userId` como desempate): orden total y
 * estable. `notConvened` (el resto del plantel) va ordenado igual y es `null`
 * para quien no es capitán.
 * Quien dejó de ser miembro no aparece ni cuenta: sus filas se borran por
 * CASCADE y, además, acá solo se serializan filas de miembros ACTUALES.
 */
export const CALLUP_CLOSED_CODE = 'CALLUP_CLOSED';
export const NOT_A_MEMBER_CODE = 'NOT_A_MEMBER';
export const NOT_CONVENED_CODE = 'NOT_CONVENED';

export const CALLUP_CLOSED_MESSAGE = 'La convocatoria de este partido ya está cerrada';
export const NOT_A_MEMBER_MESSAGE = 'Solo puedes convocar a miembros actuales del equipo';
export const NOT_CONVENED_MESSAGE = 'No estás en la convocatoria de este partido';
export const NOT_TEAM_CAPTAIN_MESSAGE = 'Solo el capitán del equipo puede armar la convocatoria';

/** Estados del partido en los que se puede convocar y responder. */
export const CALLUP_OPEN_STATUSES: readonly string[] = ['propuesto', 'confirmado'];

/**
 * Ventana de la convocatoria: el partido está `propuesto` o `confirmado` Y
 * todavía no empieza (`startAt > now`; `startAt == now` ya cuenta como
 * empezado, la misma regla que aceptar y cancelar). Rechazado, cancelado o
 * empezado (y por lo tanto también terminado o cerrado) → cerrada.
 */
export function isCallupClosed(match: { status: string; startAt: Date }, now: Date): boolean {
  return !CALLUP_OPEN_STATUSES.includes(match.status) || isMatchResponseExpired(match.startAt, now);
}

/** Error del contrato con el código en `errors[0].code`. */
export function callupError(status: number, field: string, code: string, message: string): ApiError {
  return new ApiError(status, message, [{ field, code, message }]);
}

export function callupClosedError(): ApiError {
  return callupError(409, 'match', CALLUP_CLOSED_CODE, CALLUP_CLOSED_MESSAGE);
}

export interface CallupPlayerView {
  userId: string;
  name: string;
  isCaptain: boolean;
  role: CallupRole;
  response: CallupResponse | null;
  respondedAt: string | null;
}

export interface CallupCountsView {
  titulares: number;
  banca: number;
  voy: number;
  noPuedo: number;
  sinResponder: number;
}

export interface CallupView {
  teamId: string;
  teamName: string;
  canEdit: boolean;
  closed: boolean;
  players: CallupPlayerView[];
  counts: CallupCountsView;
  mine: { role: CallupRole; response: CallupResponse | null } | null;
  notConvened: { userId: string; name: string }[] | null;
}

/** Fila de match_callups (subset que se serializa). */
export interface CallupRow {
  userId: string;
  role: string;
  response: string | null;
  respondedAt: Date | null;
}

/** Miembro ACTUAL del equipo, con el nombre (nunca el correo). */
export interface CallupMemberRow {
  userId: string;
  role: string;
  user?: { nombre: string } | null;
}

/** Por nombre (sin distinguir tildes ni mayúsculas) y, a igual nombre, por id (único en la lista). */
function byNameThenId(a: { name: string; userId: string }, b: { name: string; userId: string }): number {
  return a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }) || (a.userId < b.userId ? -1 : 1);
}

/**
 * Arma el `Callup` del equipo para quien consulta (`viewerId`, miembro actual
 * del equipo: lo garantiza el servicio).
 * - `canEdit`: quien consulta es el capitán ACTUAL y la convocatoria sigue abierta.
 *   Es una pista para la interfaz: la autoridad es el servidor (PUT re-verifica todo).
 * - `notConvened`: solo para el capitán (aunque esté cerrada); `null` para un jugador.
 */
export function toCallupView(input: {
  team: { id: string; name: string };
  members: CallupMemberRow[];
  rows: CallupRow[];
  viewerId: string;
  closed: boolean;
}): CallupView {
  const members = new Map(input.members.map((member) => [member.userId, member]));
  const viewerIsCaptain = members.get(input.viewerId)?.role === 'capitan';
  const players: CallupPlayerView[] = [];
  for (const row of input.rows) {
    const member = members.get(row.userId);
    if (!member) {
      continue; // ya no es miembro: no aparece ni cuenta
    }
    // Los CHECK de la tabla garantizan los tokens; un valor fuera del enum no sale (defensivo).
    const response = row.response === 'voy' || row.response === 'no_puedo' ? row.response : null;
    players.push({
      userId: row.userId,
      name: member.user?.nombre ?? '',
      isCaptain: member.role === 'capitan',
      role: row.role === 'titular' ? 'titular' : 'banca',
      response,
      respondedAt: response !== null && row.respondedAt ? row.respondedAt.toISOString() : null,
    });
  }
  players.sort((a, b) => (a.role === b.role ? byNameThenId(a, b) : a.role === 'titular' ? -1 : 1));
  const count = (test: (player: CallupPlayerView) => boolean): number => players.filter(test).length;
  const convened = new Set(players.map((player) => player.userId));
  const mine = players.find((player) => player.userId === input.viewerId);
  return {
    teamId: input.team.id,
    teamName: input.team.name,
    canEdit: viewerIsCaptain && !input.closed,
    closed: input.closed,
    players,
    counts: {
      titulares: count((player) => player.role === 'titular'),
      banca: count((player) => player.role === 'banca'),
      voy: count((player) => player.response === 'voy'),
      noPuedo: count((player) => player.response === 'no_puedo'),
      sinResponder: count((player) => player.response === null),
    },
    mine: mine ? { role: mine.role, response: mine.response } : null,
    notConvened: viewerIsCaptain
      ? input.members
          .filter((member) => !convened.has(member.userId))
          .map((member) => ({ userId: member.userId, name: member.user?.nombre ?? '' }))
          .sort(byNameThenId)
      : null,
  };
}
