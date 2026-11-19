import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import { asRecord, type ValidationResult } from '../../utils/validation';
import { ID_PATTERN } from '../matches/validation';

/**
 * SCRUM-226 · Validación de la convocatoria (CONTRATO de gestión deportiva, §4).
 *   GET  /api/matches/:matchId/callup?teamId=
 *   PUT  /api/matches/:matchId/callup            { players: [{ userId, role }], teamId? }
 *   POST /api/matches/:matchId/callup/response   { response: "voy" | "no_puedo", teamId? }
 * Estricta: claves o parámetros desconocidos → 400. `teamId` es opcional acá;
 * que sea OBLIGATORIO para quien integra los dos equipos lo decide el servicio
 * (400 `TEAM_REQUIRED`), que es quien conoce las membresías.
 */
export const CALLUP_ROLES = ['titular', 'banca'] as const;
export type CallupRole = (typeof CALLUP_ROLES)[number];

export const CALLUP_RESPONSES = ['voy', 'no_puedo'] as const;
export type CallupResponse = (typeof CALLUP_RESPONSES)[number];

/** Tope del contrato: a lo sumo 30 convocados por equipo y partido. */
export const MAX_CALLUP_PLAYERS = 30;

export const CALLUP_BODY_ERROR = 'El body debe ser un objeto { players: [{ userId, role }] }';
export const RESPONSE_BODY_ERROR = 'El body debe ser un objeto { response: "voy" | "no_puedo" }';
export const TEAM_ID_ERROR = 'teamId debe ser el id de uno de los dos equipos del partido';
export const PLAYERS_ERROR = `players debe ser una lista de hasta ${MAX_CALLUP_PLAYERS} jugadores`;
export const PLAYER_ITEM_ERROR = 'Cada jugador debe ser un objeto { userId, role }';
export const PLAYER_USER_ID_ERROR = 'userId debe ser el id de un miembro del equipo';
export const PLAYER_ROLE_ERROR = 'role debe ser "titular" o "banca"';
export const PLAYER_DUPLICATED_ERROR = 'El jugador está repetido en la convocatoria';
export const RESPONSE_ERROR = 'response debe ser "voy" o "no_puedo"';
export const UNKNOWN_FIELD_ERROR = 'Campo no reconocido';

/** Tope de errores informados (acota la respuesta ante un body enorme). */
const MAX_REPORTED_ERRORS = 10;
const FIELD_MAX_LENGTH = 64;

export interface CallupPlayerInput {
  userId: string;
  role: CallupRole;
}

export interface CallupQuery {
  /** `null` = no vino; el servicio lo exige si el usuario integra los dos equipos. */
  teamId: string | null;
}

export interface SaveCallupInput extends CallupQuery {
  players: CallupPlayerInput[];
}

export interface CallupResponseInput extends CallupQuery {
  response: CallupResponse;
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

/** Query de GET …/callup: solo `teamId` (una vez, como texto). */
export function validateCallupQuery(query: unknown): ValidationResult<CallupQuery> {
  const shape = rejectUnknownQuery(query, ['teamId']);
  if (shape.length > 0) {
    return { errors: shape, value: null };
  }
  const errors: FieldError[] = [];
  const teamId = readTeamId(asRecord(query).teamId, errors);
  return errors.length > 0 ? { errors, value: null } : { errors: [], value: { teamId } };
}

/**
 * Body de PUT …/callup. `players` reemplaza la lista completa: `[]` es válido
 * (desconvoca a todos). Sin repetidos y a lo sumo 30; que cada uno sea miembro
 * ACTUAL del equipo lo verifica el servicio dentro de la transacción (422).
 */
export function validateSaveCallup(body: unknown): ValidationResult<SaveCallupInput> {
  if (!isPlainObject(body)) {
    return { errors: [{ field: 'body', message: CALLUP_BODY_ERROR }], value: null };
  }
  const errors = unknownFieldErrors(body, ['players', 'teamId']);
  const teamId = readTeamId(body.teamId, errors);
  const rawPlayers = body.players;
  if (!Array.isArray(rawPlayers) || rawPlayers.length > MAX_CALLUP_PLAYERS) {
    errors.push({ field: 'players', message: PLAYERS_ERROR });
    return { errors, value: null };
  }
  const players: CallupPlayerInput[] = [];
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
    errors.push(...unknownFieldErrors(raw, ['userId', 'role'], `${field}.`));
    const { userId, role } = raw;
    if (typeof userId !== 'string' || !ID_PATTERN.test(userId)) {
      errors.push({ field: `${field}.userId`, message: PLAYER_USER_ID_ERROR });
    } else if (seen.has(userId)) {
      errors.push({ field: `${field}.userId`, message: PLAYER_DUPLICATED_ERROR });
    }
    if (typeof role !== 'string' || !CALLUP_ROLES.includes(role as CallupRole)) {
      errors.push({ field: `${field}.role`, message: PLAYER_ROLE_ERROR });
    }
    if (errors.length === before) {
      seen.add(userId as string);
      players.push({ userId: userId as string, role: role as CallupRole });
    }
  });
  if (errors.length > 0) {
    return { errors: errors.slice(0, MAX_REPORTED_ERRORS), value: null };
  }
  return { errors: [], value: { teamId, players } };
}

/** Body de POST …/callup/response. */
export function validateCallupResponse(body: unknown): ValidationResult<CallupResponseInput> {
  if (!isPlainObject(body)) {
    return { errors: [{ field: 'body', message: RESPONSE_BODY_ERROR }], value: null };
  }
  const errors = unknownFieldErrors(body, ['response', 'teamId']);
  const teamId = readTeamId(body.teamId, errors);
  const { response } = body;
  if (typeof response !== 'string' || !CALLUP_RESPONSES.includes(response as CallupResponse)) {
    errors.push({ field: 'response', message: RESPONSE_ERROR });
  }
  if (errors.length > 0) {
    return { errors: errors.slice(0, MAX_REPORTED_ERRORS), value: null };
  }
  return { errors: [], value: { teamId, response: response as CallupResponse } };
}
