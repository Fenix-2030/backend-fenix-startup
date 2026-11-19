import { ApiError } from '../../utils/httpError';
import { isMatchFinished } from '../matches/closure';

/**
 * SCRUM-228 · Asistencia al partido: reglas PURAS y serialización con la forma
 * EXACTA de `Attendance` (CONTRATO de gestión deportiva, §5):
 *
 *   Attendance = {
 *     teamId, canEdit, saved,
 *     players: [{ userId, name, role: "titular"|"banca"|null, attended: boolean|null }],
 *     counts: { attended, missed }
 *   }
 *
 * La LISTA del equipo son sus convocados si hay convocatoria guardada; si no,
 * sus miembros actuales (con `role: null`). En los dos casos son miembros
 * ACTUALES: quien dejó el equipo no aparece ni cuenta (sus filas de convocatoria
 * y de asistencia se borran por CASCADE).
 * Sin PII: de otras personas sale SOLO `userId` y `name` (nunca correo).
 * Orden: titulares, banca y, sin convocatoria, todos juntos; dentro de cada
 * grupo por nombre (y `userId` como desempate).
 * Solo la ve el propio equipo. No hay puntajes ni rankings: `counts` son dos
 * totales del equipo para ese partido, nada más.
 */
export const ATTENDANCE_NOT_AVAILABLE_CODE = 'ATTENDANCE_NOT_AVAILABLE';
export const NOT_IN_LIST_CODE = 'NOT_IN_LIST';

export const ATTENDANCE_NOT_AVAILABLE_MESSAGE =
  'La asistencia se registra cuando el partido confirmado ya terminó, y no si se cerró como no jugado';
export const NOT_IN_LIST_MESSAGE = 'Solo puedes marcar a jugadores de la lista de este partido';
export const NOT_TEAM_CAPTAIN_MESSAGE = 'Solo el capitán del equipo puede registrar la asistencia';

/** Token interno de matches.closureStatus para "no se jugó" (SCRUM-197). */
const NOT_PLAYED_CLOSURE = 'no_jugado';

/**
 * Disponible solo si el partido está `confirmado`, ya terminó (`endAt <= now`,
 * inclusive, la misma regla que cargar el resultado) y NO se cerró como "no se
 * jugó". Sin cerrar, en disputa o cerrado como jugado → disponible.
 */
export function isAttendanceAvailable(
  match: { status: string; endAt: Date; closureStatus?: string | null },
  now: Date,
): boolean {
  return match.status === 'confirmado' && isMatchFinished(match.endAt, now) && match.closureStatus !== NOT_PLAYED_CLOSURE;
}

/** Error del contrato con el código en `errors[0].code`. */
export function attendanceError(status: number, field: string, code: string, message: string): ApiError {
  return new ApiError(status, message, [{ field, code, message }]);
}

export function attendanceNotAvailableError(): ApiError {
  return attendanceError(409, 'match', ATTENDANCE_NOT_AVAILABLE_CODE, ATTENDANCE_NOT_AVAILABLE_MESSAGE);
}

export type AttendanceRole = 'titular' | 'banca';

export interface AttendancePlayerView {
  userId: string;
  name: string;
  role: AttendanceRole | null;
  attended: boolean | null;
}

export interface AttendanceView {
  teamId: string;
  canEdit: boolean;
  saved: boolean;
  players: AttendancePlayerView[];
  counts: { attended: number; missed: number };
}

/** Miembro ACTUAL del equipo, con el nombre (nunca el correo). */
export interface AttendanceMemberRow {
  userId: string;
  role: string;
  user?: { nombre: string } | null;
}

/** Fila de match_callups (solo quién y con qué puesto). */
export interface AttendanceCallupRow {
  userId: string;
  role: string;
}

/** Fila de match_attendance. */
export interface AttendanceRow {
  userId: string;
  attended: boolean;
}

/** Jugador de la lista del partido para un equipo. */
export interface AttendanceListEntry {
  userId: string;
  name: string;
  role: AttendanceRole | null;
}

const ROLE_RANK: Record<string, number> = { titular: 0, banca: 1 };

/**
 * La lista del equipo para este partido: sus convocados si hay convocatoria;
 * si no, sus miembros actuales con `role: null`. Siempre miembros ACTUALES.
 * La usan la vista y la validación del PUT (422 `NOT_IN_LIST`).
 */
export function attendanceList(members: AttendanceMemberRow[], callup: AttendanceCallupRow[]): AttendanceListEntry[] {
  const roleByUser = new Map(callup.map((row) => [row.userId, row.role]));
  const hasCallup = callup.length > 0;
  const list: AttendanceListEntry[] = [];
  for (const member of members) {
    const role = roleByUser.get(member.userId);
    if (hasCallup && role === undefined) {
      continue; // hay convocatoria y no está convocado
    }
    list.push({
      userId: member.userId,
      name: member.user?.nombre ?? '',
      role: role === undefined ? null : role === 'titular' ? 'titular' : 'banca',
    });
  }
  const rank = (entry: AttendanceListEntry): number => (entry.role === null ? 2 : ROLE_RANK[entry.role]);
  return list.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }) ||
      (a.userId < b.userId ? -1 : 1),
  );
}

/**
 * Arma el `Attendance` del equipo para quien consulta (`viewerId`, miembro
 * actual del equipo: lo garantiza el servicio).
 * - `canEdit`: quien consulta es el capitán ACTUAL. Es una pista para la
 *   interfaz: la autoridad es el servidor (PUT re-verifica todo).
 * - `saved`: el capitán ya marcó a alguien de la lista.
 * - `attended: null` = sin marcar; no cuenta en `counts`.
 */
export function toAttendanceView(input: {
  teamId: string;
  members: AttendanceMemberRow[];
  callup: AttendanceCallupRow[];
  rows: AttendanceRow[];
  viewerId: string;
}): AttendanceView {
  const marks = new Map(input.rows.map((row) => [row.userId, row.attended]));
  const players: AttendancePlayerView[] = attendanceList(input.members, input.callup).map((entry) => ({
    userId: entry.userId,
    name: entry.name,
    role: entry.role,
    attended: marks.get(entry.userId) ?? null,
  }));
  return {
    teamId: input.teamId,
    canEdit: input.members.some((member) => member.userId === input.viewerId && member.role === 'capitan'),
    saved: players.some((player) => player.attended !== null),
    players,
    counts: {
      attended: players.filter((player) => player.attended === true).length,
      missed: players.filter((player) => player.attended === false).length,
    },
  };
}
