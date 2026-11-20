import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import { clock } from '../../utils/clock';
import { santiagoMinutesOfDay } from '../../utils/santiagoDate';
import { DAY_MS, MAX_DATE_HORIZON_DAYS } from '../../utils/validation';
import { SPORTS, type Sport } from '../teams/validation';

/**
 * Validación de inputs del módulo de partidos (SCRUM-17 + SCRUM-39, match-path).
 * Enums de serialización EXACTOS del wire-contract:
 *   sport:  'futbol' | 'basquetbol' | 'otro'   (el MISMO de SCRUM-15/16,
 *           fuente única en src/modules/teams/validation.ts)
 *   status: 'propuesto' | 'confirmado' | 'rechazado' | 'cancelado'
 *           (terminales: rechazado, cancelado)
 *   side:   'proponente' | 'rival'             (null solo en partidos legados)
 * Fechas: ISO 8601 (el FE envía ISO UTC); `endAt > startAt` y `startAt` en el
 * futuro se validan acá (sin CHECK a nivel DB, Prisma no lo soporta).
 * SCRUM-24 (R3): inicio :00/:30 y duración de 60, 90 o 120 min; los errores
 * de bloque se acumulan en errors[] con los demás.
 */
export type MatchStatus = 'propuesto' | 'confirmado' | 'rechazado' | 'cancelado';

export const MATCH_STATUSES: readonly MatchStatus[] = ['propuesto', 'confirmado', 'rechazado', 'cancelado'];

/** Estados desde los que el owner puede cancelar (SCRUM-39 §4). */
export const CANCELLABLE_STATUSES: readonly MatchStatus[] = ['propuesto', 'confirmado'];

export type MatchSide = 'proponente' | 'rival';

export const MATCH_SIDES: readonly MatchSide[] = ['proponente', 'rival'];

export type MatchListScope = 'all' | 'received' | 'sent';

export const MATCH_LIST_SCOPES: readonly MatchListScope[] = ['all', 'received', 'sent'];

export interface ValidationResult<T> {
  errors: FieldError[];
  value: T | null;
}

export interface CreateMatchInput {
  sport: Sport;
  venueId: string;
  startAt: Date;
  endAt: Date;
  proposerTeamId: string;
  rivalTeamId: string;
  /** SCRUM-233: mensaje al capitán rival ya normalizado; `null` = sin mensaje. */
  message: string | null;
}

export interface ListMatchesQuery {
  scope: MatchListScope;
  status: MatchStatus | null;
  /** SCRUM-175: si viene, solo partidos con `startAt >= from` (ausente = sin filtro). */
  from?: Date;
  /** SCRUM-197: true = solo partidos terminados sin cerrar donde el usuario es capitán. */
  pendingResult?: boolean;
  limit: number;
  offset: number;
}

/** Los ids son cuids generados por Prisma; esto rechaza basura obvia. */
export const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** ISO 8601 estricto con segundos obligatorios, Z o offset numérico. */
const ISO_8601_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(\.\d{1,3})?(Z|([+-])(\d{2}):(\d{2}))$/;

/** Enteros decimales sin signo (sin espacios, sin exponentes, sin decimales). */
const UNSIGNED_INT_PATTERN = /^\d{1,10}$/;

export const DEFAULT_LIST_LIMIT = 20;
export const MAX_LIST_LIMIT = 50;
/** Tope defensivo de offset (int4 de Postgres) para no propagar un 500 de la capa de DB. */
export const MAX_LIST_OFFSET = 2_147_483_647;

export const SPORT_ERROR = 'El deporte debe ser "futbol", "basquetbol" u "otro"';
export const VENUE_ID_ERROR = 'El id de la cancha es inválido';
export const PROPOSER_TEAM_ID_ERROR = 'proposerTeamId debe ser un id de equipo válido';
export const RIVAL_TEAM_ID_ERROR = 'rivalTeamId debe ser un id de equipo válido';
export const SAME_TEAM_ERROR = 'El equipo rival debe ser distinto del equipo proponente';
export const TEAM_IDS_REMOVED_ERROR = 'teamIds ya no se acepta: usa proposerTeamId y rivalTeamId';
export const START_AT_ERROR = 'startAt debe ser una fecha ISO 8601 en el futuro';
/** SCRUM-93: tope superior de startAt (now + MAX_DATE_HORIZON_DAYS, inclusivo). */
export const START_AT_HORIZON_ERROR = 'startAt no puede superar 1 año desde hoy';
export const END_AT_ERROR = 'endAt debe ser una fecha ISO 8601 posterior a startAt';
/** SCRUM-24 (R3): bloques horarios. */
export const BLOCK_START_ERROR = 'El partido debe empezar en punto o y media (por ejemplo 19:00 o 19:30)';
export const BLOCK_DURATION_ERROR = 'La duración debe ser de 60, 90 o 120 minutos';
/** SCRUM-166: texto exacto del contrato (el frontend lo compara literalmente). */
export const START_AT_WINDOW_ERROR = 'El partido debe empezar entre las 08:00 y las 23:00 (hora de Chile)';
/** SCRUM-166: ventana de inicio en hora de Chile, en minutos desde las 00:00 (ambos extremos inclusive). */
export const START_WINDOW_FIRST_MINUTE = 8 * 60;
export const START_WINDOW_LAST_MINUTE = 23 * 60;
/** Duraciones admitidas en minutos (SCRUM-24, R3). */
export const BLOCK_DURATIONS_MINUTES: readonly number[] = [60, 90, 120];
/** SCRUM-233: mensaje opcional al capitán rival. */
export const MESSAGE_MAX_LENGTH = 280;
export const MESSAGE_ERROR = `message debe ser un texto de hasta ${MESSAGE_MAX_LENGTH} caracteres`;
export const STATUS_QUERY_ERROR =
  'El status debe ser "propuesto", "confirmado", "rechazado" o "cancelado"';
export const SCOPE_QUERY_ERROR = 'El scope debe ser "all", "received" o "sent"';
export const LIMIT_QUERY_ERROR = `El limit debe ser un entero entre 1 y ${MAX_LIST_LIMIT}`;
/** SCRUM-175: texto exacto del contrato (el frontend lo consume en SCRUM-180). */
export const FROM_QUERY_ERROR = 'from debe ser una fecha ISO 8601';
export const OFFSET_QUERY_ERROR = 'El offset debe ser un entero mayor o igual a 0';
/** SCRUM-197 */
export const PENDING_RESULT_QUERY_ERROR = 'pendingResult debe ser "true" o "false"';
export const TEAM_A_QUERY_ERROR = 'teamA debe ser un id de equipo válido';
export const TEAM_B_QUERY_ERROR = 'teamB debe ser un id de equipo válido';
export const SAME_TEAMS_QUERY_ERROR = 'teamA y teamB deben ser equipos distintos';

function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

function validateSport(raw: unknown): { errors: FieldError[]; value: Sport | null } {
  if (typeof raw !== 'string' || !SPORTS.includes(raw as Sport)) {
    return { errors: [{ field: 'sport', message: SPORT_ERROR }], value: null };
  }
  return { errors: [], value: raw as Sport };
}

/** Caracteres de control (incluye saltos de línea y tabulaciones) y separadores Unicode de línea. */
const MESSAGE_WHITESPACE_PATTERN = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g;

/**
 * SCRUM-233: `message` es opcional. Ausente, `null` o en blanco = sin mensaje.
 * Se normaliza a UNA línea (cualquier corrida de espacios, saltos o caracteres
 * de control pasa a un espacio) y se recorta. El largo se cuenta en caracteres
 * (code points), igual que `char_length` del CHECK "matches_message_check".
 */
export function validateMessage(raw: unknown): { errors: FieldError[]; value: string | null } {
  if (raw === undefined || raw === null) {
    return { errors: [], value: null };
  }
  if (typeof raw !== 'string') {
    return { errors: [{ field: 'message', message: MESSAGE_ERROR }], value: null };
  }
  // Tope duro antes de normalizar: un body enorme no se recorre entero.
  if (raw.length > MESSAGE_MAX_LENGTH * 8) {
    return { errors: [{ field: 'message', message: MESSAGE_ERROR }], value: null };
  }
  const normalized = raw.replace(MESSAGE_WHITESPACE_PATTERN, ' ').trim();
  if (normalized === '') {
    return { errors: [], value: null };
  }
  if (Array.from(normalized).length > MESSAGE_MAX_LENGTH) {
    return { errors: [{ field: 'message', message: MESSAGE_ERROR }], value: null };
  }
  return { errors: [], value: normalized };
}

function validateId(raw: unknown, field: string, message: string): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string' || !ID_PATTERN.test(raw)) {
    return { errors: [{ field, message }], value: null };
  }
  return { errors: [], value: raw };
}

/**
 * ISO 8601 válido → Date; `null` = inválido (con error propio del caller).
 * Rechaza fechas inexistentes que `Date` acepta por rollover (30-feb → 2-mar,
 * 24:00 → día siguiente; SCRUM-90): los componentes escritos en el string deben
 * coincidir con los de la `Date` resultante, leídos en UTC tras deshacer el offset.
 */
function validateIsoDate(raw: unknown): Date | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = ISO_8601_PATTERN.exec(raw);
  if (match === null) {
    return null;
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const [, year, month, day, hour, minute, second, , zone, sign, offsetHours, offsetMinutes] = match;
  const offsetMs =
    zone === 'Z' ? 0 : (sign === '-' ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes)) * 60_000;
  // Hora local del string = instante UTC + offset.
  const local = new Date(date.getTime() + offsetMs);
  if (
    local.getUTCFullYear() !== Number(year) ||
    local.getUTCMonth() + 1 !== Number(month) ||
    local.getUTCDate() !== Number(day) ||
    local.getUTCHours() !== Number(hour) ||
    local.getUTCMinutes() !== Number(minute) ||
    local.getUTCSeconds() !== Number(second)
  ) {
    return null;
  }
  return date;
}

/**
 * SCRUM-24 (R3): inicio en punto o y media, sin segundos ni milisegundos. Se
 * evalúa sobre el instante UTC: America/Santiago usa offsets de horas enteras
 * (−03/−04), así que :00/:30 en UTC es :00/:30 en hora de Chile.
 */
function isBlockStart(startAt: Date): boolean {
  const minutes = startAt.getUTCMinutes();
  return (minutes === 0 || minutes === 30) && startAt.getUTCSeconds() === 0 && startAt.getUTCMilliseconds() === 0;
}

/**
 * SCRUM-166: el inicio, leído en America/Santiago, cae entre las 08:00 y las
 * 23:00 inclusive. Solo `startAt`: `endAt` puede cruzar la medianoche. Si en el
 * futuro se agrega edición o reprogramación de partidos, debe reutilizar esta
 * misma validación.
 */
export function isWithinStartWindow(startAt: Date): boolean {
  const minutes = santiagoMinutesOfDay(startAt);
  return minutes >= START_WINDOW_FIRST_MINUTE && minutes <= START_WINDOW_LAST_MINUTE;
}

function isBlockDuration(startAt: Date, endAt: Date): boolean {
  return BLOCK_DURATIONS_MINUTES.some((minutes) => endAt.getTime() - startAt.getTime() === minutes * 60_000);
}

/**
 * Valida el body de POST /matches (SCRUM-39). `teamIds` (contrato SCRUM-17)
 * fue reemplazado por `proposerTeamId` + `rivalTeamId`: si llega → 400.
 * `now` es inyectable para tests deterministas (regla dependiente del reloj).
 * SCRUM-93: `startAt` ≤ now + MAX_DATE_HORIZON_DAYS (límite inclusivo).
 * SCRUM-166: `startAt` entre 08:00 y 23:00 en hora de Chile. Precedencia de
 * startAt (un solo error): START_AT_ERROR → HORIZON → BLOCK_START → WINDOW.
 */
export function validateCreateMatch(
  body: unknown,
  now: Date = clock.now(),
): ValidationResult<CreateMatchInput> {
  const record = asRecord(body);
  const errors: FieldError[] = [];

  const sport = validateSport(record.sport);
  errors.push(...sport.errors);
  const venueId = validateId(record.venueId, 'venueId', VENUE_ID_ERROR);
  errors.push(...venueId.errors);
  const proposerTeamId = validateId(record.proposerTeamId, 'proposerTeamId', PROPOSER_TEAM_ID_ERROR);
  errors.push(...proposerTeamId.errors);
  const rivalTeamId = validateId(record.rivalTeamId, 'rivalTeamId', RIVAL_TEAM_ID_ERROR);
  errors.push(...rivalTeamId.errors);
  if (proposerTeamId.value !== null && proposerTeamId.value === rivalTeamId.value) {
    errors.push({ field: 'rivalTeamId', message: SAME_TEAM_ERROR });
  }
  if ('teamIds' in record) {
    errors.push({ field: 'teamIds', message: TEAM_IDS_REMOVED_ERROR });
  }

  const startAt = validateIsoDate(record.startAt);
  const endAt = validateIsoDate(record.endAt);
  if (startAt === null || startAt.getTime() <= now.getTime()) {
    errors.push({ field: 'startAt', message: START_AT_ERROR });
  } else if (startAt.getTime() > now.getTime() + MAX_DATE_HORIZON_DAYS * DAY_MS) {
    // SCRUM-93: sin partidos en el año 9999; endAt queda acotado por la duración.
    errors.push({ field: 'startAt', message: START_AT_HORIZON_ERROR });
  } else if (!isBlockStart(startAt)) {
    // SCRUM-24: el error de bloque solo si la fecha ya es válida y futura.
    errors.push({ field: 'startAt', message: BLOCK_START_ERROR });
  } else if (!isWithinStartWindow(startAt)) {
    // SCRUM-166: la ventana solo si startAt ya es válido, futuro, dentro del horizonte y en :00/:30.
    errors.push({ field: 'startAt', message: START_AT_WINDOW_ERROR });
  }
  if (endAt === null || (startAt !== null && endAt.getTime() <= startAt.getTime())) {
    errors.push({ field: 'endAt', message: END_AT_ERROR });
  } else if (startAt !== null && !isBlockDuration(startAt, endAt)) {
    // SCRUM-24: la duración solo con ambas fechas válidas y endAt > startAt.
    errors.push({ field: 'endAt', message: BLOCK_DURATION_ERROR });
  }
  const message = validateMessage(record.message);
  errors.push(...message.errors);

  if (
    errors.length > 0 ||
    sport.value === null ||
    venueId.value === null ||
    proposerTeamId.value === null ||
    rivalTeamId.value === null ||
    startAt === null ||
    endAt === null
  ) {
    return { errors, value: null };
  }
  return {
    errors: [],
    value: {
      sport: sport.value,
      venueId: venueId.value,
      startAt,
      endAt,
      proposerTeamId: proposerTeamId.value,
      rivalTeamId: rivalTeamId.value,
      message: message.value,
    },
  };
}

/** Entero acotado desde un query param; `undefined` → default; inválido → null. */
function parseBoundedInt(raw: unknown, fallback: number, min: number, max: number): number | null {
  if (raw === undefined) {
    return fallback;
  }
  if (typeof raw !== 'string' || !UNSIGNED_INT_PATTERN.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    return null;
  }
  return value;
}

/** SCRUM-97: únicos params aceptados por GET /matches. */
export const LIST_MATCHES_QUERY_PARAMS = ['scope', 'status', 'from', 'pendingResult', 'limit', 'offset'] as const;

/**
 * Query de GET /matches (SCRUM-39 §7): `scope` (all|received|sent, default
 * all), `status` (enum completo, opcional), `from` (ISO 8601 estricto, opcional,
 * SCRUM-175: filtra `startAt >= from`), `limit` (1..50, default 20) y
 * `offset` (≥0, default 0). SCRUM-197: `pendingResult` ("true" | "false",
 * opcional; "false" equivale a no enviarlo). Cualquier valor inválido (incluido un param
 * repetido, que Express entrega como array) → 400 con errors[] por campo.
 */
export function validateListMatchesQuery(query: unknown): ValidationResult<ListMatchesQuery> {
  // SCRUM-97: primero la forma (params desconocidos, repetidos o anidados).
  const shapeErrors = rejectUnknownQuery(query, LIST_MATCHES_QUERY_PARAMS);
  if (shapeErrors.length > 0) {
    return { errors: shapeErrors, value: null };
  }
  const record = asRecord(query);
  const errors: FieldError[] = [];

  let scope: MatchListScope = 'all';
  if (record.scope !== undefined) {
    if (typeof record.scope !== 'string' || !MATCH_LIST_SCOPES.includes(record.scope as MatchListScope)) {
      errors.push({ field: 'scope', message: SCOPE_QUERY_ERROR });
    } else {
      scope = record.scope as MatchListScope;
    }
  }

  let status: MatchStatus | null = null;
  if (record.status !== undefined) {
    if (typeof record.status !== 'string' || !MATCH_STATUSES.includes(record.status as MatchStatus)) {
      errors.push({ field: 'status', message: STATUS_QUERY_ERROR });
    } else {
      status = record.status as MatchStatus;
    }
  }

  let from: Date | undefined;
  if (record.from !== undefined) {
    const parsed = validateIsoDate(record.from);
    if (parsed === null) {
      errors.push({ field: 'from', message: FROM_QUERY_ERROR });
    } else {
      from = parsed;
    }
  }

  let pendingResult = false;
  if (record.pendingResult !== undefined) {
    if (record.pendingResult !== 'true' && record.pendingResult !== 'false') {
      errors.push({ field: 'pendingResult', message: PENDING_RESULT_QUERY_ERROR });
    } else {
      pendingResult = record.pendingResult === 'true';
    }
  }

  const limit = parseBoundedInt(record.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
  if (limit === null) {
    errors.push({ field: 'limit', message: LIMIT_QUERY_ERROR });
  }
  const offset = parseBoundedInt(record.offset, 0, 0, MAX_LIST_OFFSET);
  if (offset === null) {
    errors.push({ field: 'offset', message: OFFSET_QUERY_ERROR });
  }

  if (errors.length > 0 || limit === null || offset === null) {
    return { errors, value: null };
  }
  const value: ListMatchesQuery = from === undefined ? { scope, status, limit, offset } : { scope, status, from, limit, offset };
  // Solo se agrega la clave si se pidió: sin el param el valor es idéntico al previo.
  return { errors: [], value: pendingResult ? { ...value, pendingResult: true } : value };
}

export interface HeadToHeadQuery {
  teamA: string;
  teamB: string;
}

/** SCRUM-197: únicos params aceptados por GET /matches/head-to-head. */
export const HEAD_TO_HEAD_QUERY_PARAMS = ['teamA', 'teamB'] as const;

/**
 * Query de GET /matches/head-to-head (SCRUM-197): `teamA` y `teamB`
 * obligatorios, ids válidos y distintos. Param desconocido o repetido → 400.
 */
export function validateHeadToHeadQuery(query: unknown): ValidationResult<HeadToHeadQuery> {
  const shapeErrors = rejectUnknownQuery(query, HEAD_TO_HEAD_QUERY_PARAMS);
  if (shapeErrors.length > 0) {
    return { errors: shapeErrors, value: null };
  }
  const record = asRecord(query);
  const teamA = validateId(record.teamA, 'teamA', TEAM_A_QUERY_ERROR);
  const teamB = validateId(record.teamB, 'teamB', TEAM_B_QUERY_ERROR);
  const errors: FieldError[] = [...teamA.errors, ...teamB.errors];
  if (teamA.value === null || teamB.value === null) {
    return { errors, value: null };
  }
  if (teamA.value === teamB.value) {
    return { errors: [{ field: 'teamB', message: SAME_TEAMS_QUERY_ERROR }], value: null };
  }
  return { errors: [], value: { teamA: teamA.value, teamB: teamB.value } };
}
