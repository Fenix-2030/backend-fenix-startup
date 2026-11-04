import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import { validateComunaIds, validateOptionalComunaIds } from '../comunas/validation';

/**
 * Validación de inputs del módulo de equipos. Los enums de serialización son
 * EXACTAMENTE los del wire-contract congelado en SCRUM-15:
 *   sport: 'futbol' | 'basquetbol' | 'otro'
 *   role:  'capitan' | 'jugador'
 */
export type Sport = 'futbol' | 'basquetbol' | 'otro';
export type MemberRole = 'capitan' | 'jugador';

export const SPORTS: readonly Sport[] = ['futbol', 'basquetbol', 'otro'];
export const ROLES: readonly MemberRole[] = ['capitan', 'jugador'];

export interface ValidationResult<T> {
  errors: FieldError[];
  value: T | null;
}

export interface CreateTeamInput {
  name: string;
  sport: Sport;
  logoUrl: string | null;
  /** SCRUM-45: opcional; si no viene se copian las comunas del creador. */
  comunaIds?: string[];
}

export interface UpdateTeamInput {
  name?: string;
  sport?: Sport;
  logoUrl?: string | null;
  /** SCRUM-45: reemplaza las comunas del equipo (solo capitán). */
  comunaIds?: string[];
}

export interface AddMemberInput {
  email: string;
}

export interface ChangeRoleInput {
  role: MemberRole;
}

const NAME_MIN_LENGTH = 1;
const NAME_MAX_LENGTH = 60;
const LOGO_URL_MAX_LENGTH = 2048;
const EMAIL_MAX_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const NAME_ERROR = 'El nombre debe tener entre 1 y 60 caracteres';
export const SPORT_ERROR = 'El deporte debe ser "futbol", "basquetbol" u "otro"';
export const LOGO_URL_ERROR = 'logoUrl debe ser una URL http(s) de hasta 2048 caracteres';
export const EMAIL_ERROR = 'El email es inválido';
export const ROLE_ERROR = 'El rol debe ser "capitan" o "jugador"';
export const EMPTY_UPDATE_ERROR = 'Debes enviar al menos un campo para actualizar';

function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

function validateName(raw: unknown): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string') {
    return { errors: [{ field: 'name', message: NAME_ERROR }], value: null };
  }
  const name = raw.trim();
  if (name.length < NAME_MIN_LENGTH || name.length > NAME_MAX_LENGTH) {
    return { errors: [{ field: 'name', message: NAME_ERROR }], value: null };
  }
  return { errors: [], value: name };
}

function validateSport(raw: unknown): { errors: FieldError[]; value: Sport | null } {
  if (typeof raw !== 'string' || !SPORTS.includes(raw as Sport)) {
    return { errors: [{ field: 'sport', message: SPORT_ERROR }], value: null };
  }
  return { errors: [], value: raw as Sport };
}

/**
 * logoUrl opcional: `undefined`/`null` → null (sin logo). Si viene string debe
 * ser URL absoluta http/https de hasta 2048 caracteres. Devuelve value
 * `undefined` cuando es INVÁLIDO (para distinguirlo de null = "sin logo").
 */
function validateLogoUrl(raw: unknown): {
  errors: FieldError[];
  value: string | null | undefined;
} {
  if (raw === undefined || raw === null) {
    return { errors: [], value: null };
  }
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > LOGO_URL_MAX_LENGTH) {
    return { errors: [{ field: 'logoUrl', message: LOGO_URL_ERROR }], value: undefined };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { errors: [{ field: 'logoUrl', message: LOGO_URL_ERROR }], value: undefined };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { errors: [{ field: 'logoUrl', message: LOGO_URL_ERROR }], value: undefined };
  }
  return { errors: [], value: raw };
}

function validateEmail(raw: unknown): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string') {
    return { errors: [{ field: 'email', message: EMAIL_ERROR }], value: null };
  }
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) {
    return { errors: [{ field: 'email', message: EMAIL_ERROR }], value: null };
  }
  return { errors: [], value: email };
}

function validateRole(raw: unknown): { errors: FieldError[]; value: MemberRole | null } {
  if (typeof raw !== 'string' || !ROLES.includes(raw as MemberRole)) {
    return { errors: [{ field: 'role', message: ROLE_ERROR }], value: null };
  }
  return { errors: [], value: raw as MemberRole };
}

export function validateCreateTeam(body: unknown): ValidationResult<CreateTeamInput> {
  const record = asRecord(body);
  const name = validateName(record.name);
  const sport = validateSport(record.sport);
  const logoUrl = validateLogoUrl(record.logoUrl);
  const comunaIds = validateOptionalComunaIds(record.comunaIds);
  const errors = [...name.errors, ...sport.errors, ...logoUrl.errors, ...comunaIds.errors];
  if (
    name.value === null ||
    sport.value === null ||
    logoUrl.value === undefined ||
    (comunaIds.present && comunaIds.value === null)
  ) {
    return { errors, value: null };
  }
  const value: CreateTeamInput = { name: name.value, sport: sport.value, logoUrl: logoUrl.value ?? null };
  if (comunaIds.value !== null) {
    value.comunaIds = comunaIds.value;
  }
  return { errors: [], value };
}

export function validateUpdateTeam(body: unknown): ValidationResult<UpdateTeamInput> {
  const record = asRecord(body);
  const hasName = 'name' in record;
  const hasSport = 'sport' in record;
  const hasLogoUrl = 'logoUrl' in record;
  const hasComunaIds = 'comunaIds' in record;
  if (!hasName && !hasSport && !hasLogoUrl && !hasComunaIds) {
    return { errors: [{ field: 'body', message: EMPTY_UPDATE_ERROR }], value: null };
  }
  const name = hasName ? validateName(record.name) : { errors: [], value: null };
  const sport = hasSport ? validateSport(record.sport) : { errors: [], value: null };
  const logoUrl = hasLogoUrl
    ? validateLogoUrl(record.logoUrl)
    : { errors: [], value: null };
  // `comunaIds` presente (aunque sea null) se valida: en PATCH no hay "copiar del capitán".
  const comunaIds = hasComunaIds
    ? validateComunaIds(record.comunaIds)
    : { errors: [], value: null };
  const errors = [...name.errors, ...sport.errors, ...logoUrl.errors, ...comunaIds.errors];
  const nameInvalid = hasName && name.value === null;
  const sportInvalid = hasSport && sport.value === null;
  const logoUrlInvalid = hasLogoUrl && logoUrl.value === undefined;
  const comunaIdsInvalid = hasComunaIds && comunaIds.value === null;
  if (nameInvalid || sportInvalid || logoUrlInvalid || comunaIdsInvalid) {
    return { errors, value: null };
  }
  const value: UpdateTeamInput = {};
  if (hasName) value.name = name.value ?? undefined;
  if (hasSport) value.sport = sport.value ?? undefined;
  if (hasLogoUrl) value.logoUrl = logoUrl.value ?? null;
  if (comunaIds.value !== null) value.comunaIds = comunaIds.value;
  return { errors: [], value };
}

export function validateAddMember(body: unknown): ValidationResult<AddMemberInput> {
  const record = asRecord(body);
  const email = validateEmail(record.email);
  if (email.value === null) {
    return { errors: email.errors, value: null };
  }
  return { errors: [], value: { email: email.value } };
}

export function validateChangeRole(body: unknown): ValidationResult<ChangeRoleInput> {
  const record = asRecord(body);
  const role = validateRole(record.role);
  if (role.value === null) {
    return { errors: role.errors, value: null };
  }
  return { errors: [], value: { role: role.value } };
}

/** SCRUM-46: query de GET /teams/:teamId/rivals (`q`, `limit`, `offset`). */
export interface RivalsQueryInput {
  search: string | null;
  limit: number;
  offset: number;
}

/** SCRUM-97: únicos params aceptados por GET /teams/:teamId/rivals. */
export const RIVALS_QUERY_PARAMS = ['q', 'limit', 'offset'] as const;

export const RIVALS_Q_MIN_LENGTH = 2;
export const RIVALS_Q_MAX_LENGTH = 60;
export const RIVALS_LIMIT_DEFAULT = 20;
export const RIVALS_LIMIT_MAX = 50;
/** Tope técnico de `offset` (int4 de Postgres): evita enviar enteros fuera de rango a SQL. */
export const RIVALS_OFFSET_MAX = 2_147_483_647;

export const RIVALS_Q_ERROR = 'La búsqueda debe tener entre 2 y 60 caracteres';
export const RIVALS_LIMIT_ERROR = 'limit debe ser un entero entre 1 y 50';
export const RIVALS_OFFSET_ERROR = 'offset debe ser un entero mayor o igual a 0';

const NON_NEGATIVE_INTEGER_PATTERN = /^\d{1,10}$/;

/** Entero no negativo en forma decimal estricta; `undefined` si el valor no lo es (arrays, "1.5", "-1", "abc"). */
function parseNonNegativeInteger(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !NON_NEGATIVE_INTEGER_PATTERN.test(raw)) {
    return undefined;
  }
  return Number(raw);
}

/**
 * `q` opcional: si viene se le hace trim y debe quedar con 2..60 caracteres
 * (`q=` o solo espacios → 400). `limit` 1..50 (default 20) y `offset` ≥ 0
 * (default 0). Se reportan TODOS los campos inválidos.
 */
export function validateRivalsQuery(query: unknown): ValidationResult<RivalsQueryInput> {
  // SCRUM-97: primero la forma (params desconocidos, repetidos o anidados).
  const shapeErrors = rejectUnknownQuery(query, RIVALS_QUERY_PARAMS);
  if (shapeErrors.length > 0) {
    return { errors: shapeErrors, value: null };
  }
  const record = asRecord(query);
  const errors: FieldError[] = [];

  let search: string | null = null;
  if (record.q !== undefined) {
    const q = typeof record.q === 'string' ? record.q.trim() : null;
    if (q === null || q.length < RIVALS_Q_MIN_LENGTH || q.length > RIVALS_Q_MAX_LENGTH) {
      errors.push({ field: 'q', message: RIVALS_Q_ERROR });
    } else {
      search = q;
    }
  }

  let limit = RIVALS_LIMIT_DEFAULT;
  if (record.limit !== undefined) {
    const parsed = parseNonNegativeInteger(record.limit);
    if (parsed === undefined || parsed < 1 || parsed > RIVALS_LIMIT_MAX) {
      errors.push({ field: 'limit', message: RIVALS_LIMIT_ERROR });
    } else {
      limit = parsed;
    }
  }

  let offset = 0;
  if (record.offset !== undefined) {
    const parsed = parseNonNegativeInteger(record.offset);
    if (parsed === undefined || parsed > RIVALS_OFFSET_MAX) {
      errors.push({ field: 'offset', message: RIVALS_OFFSET_ERROR });
    } else {
      offset = parsed;
    }
  }

  if (errors.length > 0) {
    return { errors, value: null };
  }
  return { errors: [], value: { search, limit, offset } };
}

/** SCRUM-97: query de GET /teams (`includeArchived`). */
export interface ListTeamsQuery {
  includeArchived: boolean;
}

/** SCRUM-97: únicos params aceptados por GET /teams. */
export const LIST_TEAMS_QUERY_PARAMS = ['includeArchived'] as const;

/**
 * `includeArchived` es leniente con el valor (solo `true` lo activa; cualquier
 * otro texto = false, como antes), pero un param desconocido o repetido → 400.
 */
export function validateListTeamsQuery(query: unknown): ValidationResult<ListTeamsQuery> {
  const shapeErrors = rejectUnknownQuery(query, LIST_TEAMS_QUERY_PARAMS);
  if (shapeErrors.length > 0) {
    return { errors: shapeErrors, value: null };
  }
  const record = asRecord(query);
  return { errors: [], value: { includeArchived: record.includeArchived === 'true' } };
}
