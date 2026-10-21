import type { FieldError } from '../../utils/httpError';
import { SPORTS, type Sport } from '../teams/validation';

/**
 * Validación de inputs del módulo de partidos (SCRUM-17, match-path). Los
 * enums de serialización son EXACTAMENTE los del wire-contract congelado:
 *   sport:  'futbol' | 'basquetbol' | 'otro'   (el MISMO de SCRUM-15/16,
 *           fuente única en src/modules/teams/validation.ts)
 *   status: 'propuesto' | 'confirmado' | 'cancelado'
 * Fechas: ISO 8601 (el FE envía ISO UTC); `endAt > startAt` y `startAt` en el
 * futuro se validan acá (sin CHECK a nivel DB, Prisma no lo soporta).
 */
export type MatchStatus = 'propuesto' | 'confirmado' | 'cancelado';

export const MATCH_STATUSES: readonly MatchStatus[] = ['propuesto', 'confirmado', 'cancelado'];

export interface ValidationResult<T> {
  errors: FieldError[];
  value: T | null;
}

export interface CreateMatchInput {
  sport: Sport;
  venueId: string;
  startAt: Date;
  endAt: Date;
  teamIds: string[];
}

export interface UpdateMatchInput {
  sport?: Sport;
  venueId?: string;
  startAt?: Date;
  endAt?: Date;
  teamIds?: string[];
  /** El contrato solo acepta la transición a "confirmado" vía PATCH. */
  status?: 'confirmado';
}

export interface ListMatchesQuery {
  status: MatchStatus | null;
}

/** Los ids son cuids generados por Prisma; esto rechaza basura obvia. */
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** ISO 8601 estricto con segundos obligatorios, Z o offset numérico. */
const ISO_8601_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;

const MIN_TEAM_IDS = 1;
const MAX_TEAM_IDS = 2;

export const SPORT_ERROR = 'El deporte debe ser "futbol", "basquetbol" u "otro"';
export const VENUE_ID_ERROR = 'El id de la cancha es inválido';
export const TEAM_ID_ERROR = 'teamIds debe ser un array de 1 o 2 ids de equipo únicos';
export const START_AT_ERROR = 'startAt debe ser una fecha ISO 8601 en el futuro';
export const END_AT_ERROR = 'endAt debe ser una fecha ISO 8601 posterior a startAt';
export const STATUS_ERROR = 'El status solo puede cambiarse a "confirmado"';
export const EMPTY_UPDATE_ERROR = 'Debés enviar al menos un campo para actualizar';

function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

function validateSport(raw: unknown): { errors: FieldError[]; value: Sport | null } {
  if (typeof raw !== 'string' || !SPORTS.includes(raw as Sport)) {
    return { errors: [{ field: 'sport', message: SPORT_ERROR }], value: null };
  }
  return { errors: [], value: raw as Sport };
}

function validateId(raw: unknown, field: string, message: string): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string' || !ID_PATTERN.test(raw)) {
    return { errors: [{ field, message }], value: null };
  }
  return { errors: [], value: raw };
}

/** ISO 8601 válido → Date; `null` = inválido (con error propio del caller). */
function validateIsoDate(raw: unknown): Date | null {
  if (typeof raw !== 'string' || !ISO_8601_PATTERN.test(raw)) {
    return null;
  }
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  return date;
}

function validateTeamIds(raw: unknown): { errors: FieldError[]; value: string[] | null } {
  if (!Array.isArray(raw)) {
    return { errors: [{ field: 'teamIds', message: TEAM_ID_ERROR }], value: null };
  }
  const ids = raw.map((item) => (typeof item === 'string' ? item : ''));
  const unique = new Set(ids);
  const allValid =
    ids.length >= MIN_TEAM_IDS &&
    ids.length <= MAX_TEAM_IDS &&
    unique.size === ids.length &&
    ids.every((id) => ID_PATTERN.test(id));
  if (!allValid) {
    return { errors: [{ field: 'teamIds', message: TEAM_ID_ERROR }], value: null };
  }
  return { errors: [], value: ids };
}

/**
 * Valida el body de POST /matches. `now` es inyectable para tests
 * deterministas (la regla "startAt en el futuro" es dependiente del reloj).
 */
export function validateCreateMatch(
  body: unknown,
  now: Date = new Date(),
): ValidationResult<CreateMatchInput> {
  const record = asRecord(body);
  const sport = validateSport(record.sport);
  const venueId = validateId(record.venueId, 'venueId', VENUE_ID_ERROR);
  const teamIds = validateTeamIds(record.teamIds);

  const startAtRaw = validateIsoDate(record.startAt);
  const endAtRaw = validateIsoDate(record.endAt);
  const dateErrors: FieldError[] = [];
  if (startAtRaw === null) {
    dateErrors.push({ field: 'startAt', message: START_AT_ERROR });
  }
  if (endAtRaw === null) {
    dateErrors.push({ field: 'endAt', message: END_AT_ERROR });
  }
  if (startAtRaw !== null && startAtRaw.getTime() <= now.getTime()) {
    dateErrors.push({ field: 'startAt', message: START_AT_ERROR });
  }
  if (startAtRaw !== null && endAtRaw !== null && endAtRaw.getTime() <= startAtRaw.getTime()) {
    dateErrors.push({ field: 'endAt', message: END_AT_ERROR });
  }

  const errors = [...sport.errors, ...venueId.errors, ...teamIds.errors, ...dateErrors];
  if (sport.value === null || venueId.value === null || teamIds.value === null ||
      startAtRaw === null || endAtRaw === null ||
      (startAtRaw !== null && startAtRaw.getTime() <= now.getTime()) ||
      (startAtRaw !== null && endAtRaw !== null && endAtRaw.getTime() <= startAtRaw.getTime())) {
    return { errors, value: null };
  }
  return {
    errors: [],
    value: {
      sport: sport.value,
      venueId: venueId.value as string,
      startAt: startAtRaw as Date,
      endAt: endAtRaw as Date,
      teamIds: teamIds.value as string[],
    },
  };
}

/**
 * Valida el body de PATCH /matches (parcial, ≥1 campo). Fechas: formato ISO
 * y, si vienen ambas, `endAt > startAt`; el chequeo contra el valor guardado
 * (cuando solo se parchea una fecha) lo hace el servicio sobre el estado
 * mergeado. `status` solo acepta "confirmado" (400 para cualquier otro token,
 * incluidos "propuesto" y "cancelado" — AC-06).
 */
export function validateUpdateMatch(
  body: unknown,
  now: Date = new Date(),
): ValidationResult<UpdateMatchInput> {
  const record = asRecord(body);
  const hasSport = 'sport' in record;
  const hasVenueId = 'venueId' in record;
  const hasStartAt = 'startAt' in record;
  const hasEndAt = 'endAt' in record;
  const hasTeamIds = 'teamIds' in record;
  const hasStatus = 'status' in record;
  if (!hasSport && !hasVenueId && !hasStartAt && !hasEndAt && !hasTeamIds && !hasStatus) {
    return { errors: [{ field: 'body', message: EMPTY_UPDATE_ERROR }], value: null };
  }

  const sport = hasSport ? validateSport(record.sport) : { errors: [] as FieldError[], value: null as Sport | null };
  const venueId = hasVenueId
    ? validateId(record.venueId, 'venueId', VENUE_ID_ERROR)
    : { errors: [] as FieldError[], value: null as string | null };
  const teamIds = hasTeamIds ? validateTeamIds(record.teamIds) : { errors: [] as FieldError[], value: null as string[] | null };

  const startAt = hasStartAt ? validateIsoDate(record.startAt) : null;
  const endAt = hasEndAt ? validateIsoDate(record.endAt) : null;
  const dateErrors: FieldError[] = [];
  if (hasStartAt && startAt === null) {
    dateErrors.push({ field: 'startAt', message: START_AT_ERROR });
  }
  const startInPast = hasStartAt && startAt !== null && startAt.getTime() <= now.getTime();
  if (startInPast) {
    dateErrors.push({ field: 'startAt', message: START_AT_ERROR });
  }
  if (hasEndAt && endAt === null) {
    dateErrors.push({ field: 'endAt', message: END_AT_ERROR });
  }
  if (hasStartAt && hasEndAt && startAt !== null && endAt !== null && endAt.getTime() <= startAt.getTime()) {
    dateErrors.push({ field: 'endAt', message: END_AT_ERROR });
  }

  let statusValue: 'confirmado' | null = null;
  const statusErrors: FieldError[] = [];
  if (hasStatus) {
    if (record.status !== 'confirmado') {
      statusErrors.push({ field: 'status', message: STATUS_ERROR });
    } else {
      statusValue = 'confirmado';
    }
  }

  const errors = [...sport.errors, ...venueId.errors, ...teamIds.errors, ...dateErrors, ...statusErrors];
  const invalid =
    (hasSport && sport.value === null) ||
    (hasVenueId && venueId.value === null) ||
    (hasTeamIds && teamIds.value === null) ||
    (hasStartAt && startAt === null) ||
    startInPast ||
    (hasEndAt && endAt === null) ||
    (hasStartAt && hasEndAt && startAt !== null && endAt !== null && endAt.getTime() <= startAt.getTime()) ||
    (hasStatus && statusValue === null);
  if (invalid) {
    return { errors, value: null };
  }

  const value: UpdateMatchInput = {};
  if (hasSport) value.sport = sport.value as Sport;
  if (hasVenueId) value.venueId = venueId.value as string;
  if (hasStartAt) value.startAt = startAt as Date;
  if (hasEndAt) value.endAt = endAt as Date;
  if (hasTeamIds) value.teamIds = teamIds.value as string[];
  if (hasStatus) value.status = statusValue as 'confirmado';
  return { errors: [], value };
}

/** `?status=` opcional; ausente → null; token fuera del enum → 400. */
export function validateListMatchesQuery(query: unknown): ValidationResult<ListMatchesQuery> {
  const record = asRecord(query);
  const raw = record.status;
  if (raw === undefined) {
    return { errors: [], value: { status: null } };
  }
  if (typeof raw !== 'string' || !MATCH_STATUSES.includes(raw as MatchStatus)) {
    return {
      errors: [{ field: 'status', message: 'El status debe ser "propuesto", "confirmado" o "cancelado"' }],
      value: null,
    };
  }
  return { errors: [], value: { status: raw as MatchStatus } };
}
