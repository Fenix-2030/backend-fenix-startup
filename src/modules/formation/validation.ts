import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import type { ValidationResult } from '../../utils/validation';
import { FORMATION_BASES, isBaseOf, isFormationFormat, slotCountOf, type FormationFormat } from './rules';

/**
 * SCRUM-203 · Validación de `PUT /api/teams/:teamId/formation`, estricta:
 * body `{ format, base, slots: [{ x, y, userId }] }`.
 *   - `format`: "f5" | "f7" | "f11";
 *   - `base`: una de las 3 formaciones de ese formato;
 *   - `slots`: exactamente tantos cupos como la base (arquero incluido), en su orden;
 *   - cada cupo: `x` e `y` números de 0 a 100 (se redondean a 2 decimales) y
 *     `userId` string (id de usuario) o null (cupo libre);
 *   - un jugador no puede estar en dos cupos.
 * Que cada `userId` sea miembro ACTUAL se decide en el servicio, dentro de la
 * transacción. Los mensajes son fijos y no reflejan valores recibidos.
 */
export const FORMATION_INVALID_MESSAGE = 'Datos de formación inválidos';
export const FORMATION_QUERY_INVALID_MESSAGE = 'Parámetros de formación inválidos';

export const BODY_ERROR = 'El body debe ser un objeto { format, base, slots }';
export const UNKNOWN_FIELD_ERROR = 'Campo no reconocido';
export const FORMAT_ERROR = 'format debe ser "f5", "f7" o "f11"';
export const BASE_ERROR = 'base no es una formación de ese formato';
export const SLOTS_ERROR = 'slots debe ser una lista de cupos { x, y, userId }';
export const SLOTS_COUNT_ERROR = 'slots debe tener un cupo por puesto de la formación';
export const SLOT_ERROR = 'Cada cupo debe ser un objeto { x, y, userId }';
export const COORD_ERROR = 'x e y deben ser números entre 0 y 100';
export const USER_ID_ERROR = 'userId debe ser un id de usuario o null';
export const DUPLICATE_USER_ERROR = 'Un jugador no puede estar en dos cupos';

const MAX_REPORTED_ERRORS = 10;
const FIELD_MAX_LENGTH = 64;
const MAX_SLOTS = 11;
const USER_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const BODY_KEYS: readonly string[] = ['format', 'base', 'slots'];
const SLOT_KEYS: readonly string[] = ['x', 'y', 'userId'];

export interface FormationSlotInput {
  x: number;
  y: number;
  userId: string | null;
}

export interface SaveFormationInput {
  format: FormationFormat;
  base: string;
  slots: FormationSlotInput[];
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[], prefix: string): FieldError[] {
  return Object.keys(record)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ field: `${prefix}${key.slice(0, FIELD_MAX_LENGTH)}`, message: UNKNOWN_FIELD_ERROR }));
}

function isCoord(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 && raw <= 100;
}

/** 2 decimales bastan (la cancha mide 100 × 100 unidades). */
export function roundCoord(value: number): number {
  return Math.round(value * 100) / 100;
}

function invalid(errors: FieldError[]): ValidationResult<SaveFormationInput> {
  return { errors: errors.slice(0, MAX_REPORTED_ERRORS), value: null };
}

export function validateSaveFormation(body: unknown): ValidationResult<SaveFormationInput> {
  if (!isPlainObject(body)) {
    return invalid([{ field: 'body', message: BODY_ERROR }]);
  }
  const errors = unknownKeys(body, BODY_KEYS, '');
  const { format, base, slots: raw } = body;
  if (!isFormationFormat(format)) {
    return invalid([...errors, { field: 'format', message: FORMAT_ERROR }]);
  }
  if (!isBaseOf(format, base)) {
    return invalid([...errors, { field: 'base', message: BASE_ERROR }]);
  }
  if (!Array.isArray(raw)) {
    return invalid([...errors, { field: 'slots', message: SLOTS_ERROR }]);
  }
  if (raw.length > MAX_SLOTS || raw.length !== slotCountOf(base)) {
    // Se corta acá: no se recorre una lista de largo arbitrario.
    return invalid([...errors, { field: 'slots', message: SLOTS_COUNT_ERROR }]);
  }
  const slots: FormationSlotInput[] = [];
  const seen = new Set<string>();
  raw.forEach((item: unknown, index) => {
    const field = `slots[${index}]`;
    if (!isPlainObject(item)) {
      errors.push({ field, message: SLOT_ERROR });
      return;
    }
    const slotErrors = unknownKeys(item, SLOT_KEYS, `${field}.`);
    const { x, y, userId } = item;
    if (!isCoord(x) || !isCoord(y)) {
      slotErrors.push({ field: `${field}.${isCoord(x) ? 'y' : 'x'}`, message: COORD_ERROR });
    }
    const validUser = userId === null || (typeof userId === 'string' && USER_ID_PATTERN.test(userId));
    if (!validUser) {
      slotErrors.push({ field: `${field}.userId`, message: USER_ID_ERROR });
    }
    if (slotErrors.length > 0 || !isCoord(x) || !isCoord(y)) {
      errors.push(...slotErrors);
      return;
    }
    const user = userId as string | null;
    if (user !== null) {
      if (seen.has(user)) {
        errors.push({ field: `${field}.userId`, message: DUPLICATE_USER_ERROR });
        return;
      }
      seen.add(user);
    }
    slots.push({ x: roundCoord(x), y: roundCoord(y), userId: user });
  });
  if (errors.length > 0) {
    return invalid(errors);
  }
  return { errors: [], value: { format, base, slots } };
}

/** Las rutas de la formación no aceptan query string. */
export function validateNoQuery(query: unknown): FieldError[] {
  return rejectUnknownQuery(query, []);
}

/** Para los tests: todas las bases válidas de todos los formatos. */
export const ALL_BASES: readonly string[] = Object.values(FORMATION_BASES).flat();
