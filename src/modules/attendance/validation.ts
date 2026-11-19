import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import { asRecord, type ValidationResult } from '../../utils/validation';
import { ID_PATTERN } from '../matches/validation';

/**
 * SCRUM-228 · Validación de la asistencia (CONTRATO de gestión deportiva, §5).
 *   GET /api/matches/:matchId/attendance?teamId=
 *   PUT /api/matches/:matchId/attendance   { players: [{ userId, attended }], teamId? }
 * Estricta: claves o parámetros desconocidos → 400. `teamId` es opcional acá;
 * que sea OBLIGATORIO para quien integra los dos equipos lo decide el servicio
 * (400 `TEAM_REQUIRED`), igual que en la convocatoria.
 */

/**
 * Tope del cuerpo. La lista es la convocatoria (a lo sumo 30) o, sin
 * convocatoria, el plantel, que hoy no tiene tope: 100 cubre cualquier plantel
 * real y acota la escritura.
 */
export const MAX_ATTENDANCE_PLAYERS = 100;

export const ATTENDANCE_BODY_ERROR = 'El body debe ser un objeto { players: [{ userId, attended }] }';
export const TEAM_ID_ERROR = 'teamId debe ser el id de uno de los dos equipos del partido';
export const PLAYERS_ERROR = `players debe ser una lista de hasta ${MAX_ATTENDANCE_PLAYERS} jugadores`;
export const PLAYER_ITEM_ERROR = 'Cada jugador debe ser un objeto { userId, attended }';
export const PLAYER_USER_ID_ERROR = 'userId debe ser el id de un jugador de la lista';
export const PLAYER_ATTENDED_ERROR = 'attended debe ser true, false o null (sin marcar)';
export const PLAYER_DUPLICATED_ERROR = 'El jugador está repetido en la asistencia';
export const UNKNOWN_FIELD_ERROR = 'Campo no reconocido';

/** Tope de errores informados (acota la respuesta ante un body enorme). */
const MAX_REPORTED_ERRORS = 10;
const FIELD_MAX_LENGTH = 64;

export interface AttendancePlayerInput {
  userId: string;
  /** `null` = sin marcar (equivale a no enviar al jugador). */
  attended: boolean | null;
}

export interface AttendanceQuery {
  /** `null` = no vino; el servicio lo exige si el usuario integra los dos equipos. */
  teamId: string | null;
}

export interface SaveAttendanceInput extends AttendanceQuery {
  players: AttendancePlayerInput[];
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

/** Claves fuera de `allowed` → un error por clave (nombre recortado), hasta el tope. */
function unknownFieldErrors(record: Record<string, unknown>, allowed: readonly string[], prefix = ''): FieldError[] {
  return Object.keys(record)
    .filter((key) => !allowed.includes(key))
    .slice(0, MAX_REPORTED_ERRORS)
    .map((key) => ({ field: `${prefix}${key.slice(0, FIELD_MAX_LENGTH)}`, message: UNKNOWN_FIELD_ERROR }));
}

/** `teamId` opcional: ausente → `null`; presente → id con el formato de siempre. */
function readTeamId(raw: unknown, errors: FieldError[]): string | null {
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string' || !ID_PATTERN.test(raw)) {
    errors.push({ field: 'teamId', message: TEAM_ID_ERROR });
    return null;
  }
  return raw;
}

/** Query de GET …/attendance: solo `teamId` (una vez, como texto). */
export function validateAttendanceQuery(query: unknown): ValidationResult<AttendanceQuery> {
  const shape = rejectUnknownQuery(query, ['teamId']);
  if (shape.length > 0) {
    return { errors: shape, value: null };
  }
  const errors: FieldError[] = [];
  const teamId = readTeamId(asRecord(query).teamId, errors);
  return errors.length > 0 ? { errors, value: null } : { errors: [], value: { teamId } };
}

/**
 * Body de PUT …/attendance. `players` reemplaza la asistencia completa del
 * equipo: quien no viene (o viene con `attended: null`) queda sin marcar, y
 * `[]` la borra entera. Sin repetidos. Que cada `userId` esté en la lista del
 * partido lo verifica el servicio dentro de la transacción (422 `NOT_IN_LIST`).
 */
export function validateSaveAttendance(body: unknown): ValidationResult<SaveAttendanceInput> {
  if (!isPlainObject(body)) {
    return { errors: [{ field: 'body', message: ATTENDANCE_BODY_ERROR }], value: null };
  }
  const errors = unknownFieldErrors(body, ['players', 'teamId']);
  const teamId = readTeamId(body.teamId, errors);
  const rawPlayers = body.players;
  if (!Array.isArray(rawPlayers) || rawPlayers.length > MAX_ATTENDANCE_PLAYERS) {
    errors.push({ field: 'players', message: PLAYERS_ERROR });
    return { errors, value: null };
  }
  const players: AttendancePlayerInput[] = [];
  const seen = new Set<string>();
  rawPlayers.forEach((raw: unknown, index) => {
    if (errors.length >= MAX_REPORTED_ERRORS) {
      return;
    }
    const field = `players[${index}]`;
    if (!isPlainObject(raw)) {
      errors.push({ field, message: PLAYER_ITEM_ERROR });
      return;
    }
    const before = errors.length;
    errors.push(...unknownFieldErrors(raw, ['userId', 'attended'], `${field}.`));
    const { userId, attended } = raw;
    if (typeof userId !== 'string' || !ID_PATTERN.test(userId)) {
      errors.push({ field: `${field}.userId`, message: PLAYER_USER_ID_ERROR });
    } else if (seen.has(userId)) {
      errors.push({ field: `${field}.userId`, message: PLAYER_DUPLICATED_ERROR });
    }
    if (typeof attended !== 'boolean' && attended !== null) {
      errors.push({ field: `${field}.attended`, message: PLAYER_ATTENDED_ERROR });
    }
    if (errors.length === before) {
      seen.add(userId as string);
      players.push({ userId: userId as string, attended: attended as boolean | null });
    }
  });
  if (errors.length > 0) {
    return { errors: errors.slice(0, MAX_REPORTED_ERRORS), value: null };
  }
  return { errors: [], value: { teamId, players } };
}
