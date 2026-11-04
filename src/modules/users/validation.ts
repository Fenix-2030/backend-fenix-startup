import { asRecord, type ValidationResult } from '../../utils/validation';
import { validateComunaIds } from '../comunas/validation';

export interface ReplaceComunasInput {
  comunaIds: string[];
}

/** Body de PUT /users/me/comunas: `{ comunaIds }` OBLIGATORIO (validación compartida). */
export function validateReplaceComunas(body: unknown): ValidationResult<ReplaceComunasInput> {
  const comunaIds = validateComunaIds(asRecord(body).comunaIds);
  if (comunaIds.value === null) {
    return { errors: comunaIds.errors, value: null };
  }
  return { errors: [], value: { comunaIds: comunaIds.value } };
}
