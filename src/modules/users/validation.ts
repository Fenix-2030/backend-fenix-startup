import type { FieldError } from '../../utils/httpError';
import { validateComunaIds } from '../comunas/validation';

export interface ReplaceComunasInput {
  comunaIds: string[];
}

export interface ValidationResult<T> {
  errors: FieldError[];
  value: T | null;
}

function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

/** Body de PUT /users/me/comunas: `{ comunaIds }` OBLIGATORIO (validación compartida). */
export function validateReplaceComunas(body: unknown): ValidationResult<ReplaceComunasInput> {
  const comunaIds = validateComunaIds(asRecord(body).comunaIds);
  if (comunaIds.value === null) {
    return { errors: comunaIds.errors, value: null };
  }
  return { errors: [], value: { comunaIds: comunaIds.value } };
}
