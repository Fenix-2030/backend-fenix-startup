import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import type { ValidationResult } from '../../utils/validation';
import {
  AVAILABILITY_MAX_CELLS,
  cellIndex,
  isAvailabilityDay,
  isAvailabilitySlot,
  sortCells,
  type AvailabilityCell,
} from './rules';

/**
 * SCRUM-224 · Validación de `PUT /api/users/me/availability` (contrato §3):
 * body `{ slots: [{ day, slot }] }`, estricto.
 *   - el body es un objeto y su única clave es `slots` (otra clave → 400);
 *   - `slots` es una lista de 0 a 21 casillas (`[]` es válido: "no puedo ningún día");
 *   - cada casilla es un objeto con exactamente `day` (entero 1..7, número JSON)
 *     y `slot` ("manana" | "tarde" | "noche", exacto);
 *   - sin casillas repetidas.
 * Los mensajes son fijos: NUNCA reflejan el valor recibido (es un dato personal
 * y no debe viajar de vuelta en un error ni terminar en un registro). Del input
 * solo se refleja el NOMBRE de una clave desconocida, recortado, como en el Muro.
 * Se informan como máximo `MAX_REPORTED_ERRORS` errores.
 */
export const AVAILABILITY_INVALID_MESSAGE = 'Datos de disponibilidad inválidos';
export const AVAILABILITY_QUERY_INVALID_MESSAGE = 'Parámetros de disponibilidad inválidos';

export const BODY_ERROR = 'El body debe ser un objeto { slots }';
export const UNKNOWN_FIELD_ERROR = 'Campo no reconocido';
export const SLOTS_ERROR = 'slots debe ser una lista de casillas { day, slot }';
export const SLOTS_MAX_ERROR = `slots admite como máximo ${AVAILABILITY_MAX_CELLS} casillas`;
export const CELL_ERROR = 'Cada casilla debe ser un objeto { day, slot }';
export const DAY_ERROR = 'day debe ser un entero entre 1 (lunes) y 7 (domingo)';
export const SLOT_ERROR = 'slot debe ser "manana", "tarde" o "noche"';
export const DUPLICATE_ERROR = 'Hay casillas repetidas';

const MAX_REPORTED_ERRORS = 10;
const FIELD_MAX_LENGTH = 64;
const CELL_KEYS: readonly string[] = ['day', 'slot'];

export interface ReplaceAvailabilityInput {
  /** Casillas válidas, sin repetidos y en el orden de la grilla. */
  slots: AvailabilityCell[];
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[], prefix: string): FieldError[] {
  return Object.keys(record)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ field: `${prefix}${key.slice(0, FIELD_MAX_LENGTH)}`, message: UNKNOWN_FIELD_ERROR }));
}

function invalid(errors: FieldError[]): ValidationResult<ReplaceAvailabilityInput> {
  return { errors: errors.slice(0, MAX_REPORTED_ERRORS), value: null };
}

export function validateReplaceAvailability(body: unknown): ValidationResult<ReplaceAvailabilityInput> {
  if (!isPlainObject(body)) {
    return invalid([{ field: 'body', message: BODY_ERROR }]);
  }
  const errors = unknownKeys(body, ['slots'], '');
  const raw = body.slots;
  if (!Array.isArray(raw)) {
    return invalid([...errors, { field: 'slots', message: SLOTS_ERROR }]);
  }
  if (raw.length > AVAILABILITY_MAX_CELLS) {
    // Se corta acá: no se recorre una lista arbitrariamente larga.
    return invalid([...errors, { field: 'slots', message: SLOTS_MAX_ERROR }]);
  }
  const cells: AvailabilityCell[] = [];
  const seen = new Set<number>();
  raw.forEach((item: unknown, index) => {
    const field = `slots[${index}]`;
    if (!isPlainObject(item)) {
      errors.push({ field, message: CELL_ERROR });
      return;
    }
    const cellErrors = unknownKeys(item, CELL_KEYS, `${field}.`);
    const { day, slot } = item;
    if (!isAvailabilityDay(day)) {
      cellErrors.push({ field: `${field}.day`, message: DAY_ERROR });
    }
    if (!isAvailabilitySlot(slot)) {
      cellErrors.push({ field: `${field}.slot`, message: SLOT_ERROR });
    }
    if (cellErrors.length > 0 || !isAvailabilityDay(day) || !isAvailabilitySlot(slot)) {
      errors.push(...cellErrors);
      return;
    }
    const cell: AvailabilityCell = { day, slot };
    const key = cellIndex(cell);
    if (seen.has(key)) {
      errors.push({ field, message: DUPLICATE_ERROR });
      return;
    }
    seen.add(key);
    cells.push(cell);
  });
  if (errors.length > 0) {
    return invalid(errors);
  }
  return { errors: [], value: { slots: sortCells(cells) } };
}

/** Las tres rutas de disponibilidad no aceptan query string (contrato: query estricto). */
export function validateNoQuery(query: unknown): FieldError[] {
  return rejectUnknownQuery(query, []);
}
