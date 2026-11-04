import type { FieldError } from './httpError';

/**
 * SCRUM-92 (§4.2.2 "rechaza lo desconocido"): chequeo de FORMA de la query
 * string, previo a la validación campo a campo de cada endpoint.
 *
 * - Param no reconocido (no está en `allowed`) → `{ field: '<param>' }`.
 * - Param reconocido pero repetido (`?sport=a&sport=b`) o con forma anidada
 *   (`?sport[x]=a`, `?sport[]=a`): Express 4 (qs) lo entrega como array u
 *   objeto, no como texto → `{ field: '<param>' }` con mensaje de repetido.
 *   Así ningún param se acepta "a medias" (p. ej. `includeArchived`, que es
 *   leniente con valores raros, tampoco acepta repetidos).
 *
 * Devuelve `[]` si la query es válida en forma. El nombre se refleja en
 * `field` (lo pide el contrato de error), recortado a 64 caracteres, y se
 * informan como máximo `MAX_REPORTED` errores para acotar la respuesta.
 *
 * Uso: `const shape = rejectUnknownQuery(req.query, ['from', 'days']);`
 * y si `shape.length > 0` → 400 con esos errores.
 */
export const UNKNOWN_QUERY_PARAM_ERROR = 'Parámetro no reconocido';
export const REPEATED_QUERY_PARAM_ERROR = 'El parámetro debe enviarse una sola vez, como texto';

const FIELD_MAX_LENGTH = 64;
const MAX_REPORTED = 10;

export function rejectUnknownQuery(query: unknown, allowed: readonly string[]): FieldError[] {
  if (typeof query !== 'object' || query === null) {
    return [];
  }
  const allowedSet = new Set(allowed);
  const errors: FieldError[] = [];
  for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
    if (errors.length >= MAX_REPORTED) {
      break;
    }
    const field = key.length > FIELD_MAX_LENGTH ? key.slice(0, FIELD_MAX_LENGTH) : key;
    if (!allowedSet.has(key)) {
      errors.push({ field, message: UNKNOWN_QUERY_PARAM_ERROR });
    } else if (typeof value !== 'string') {
      errors.push({ field, message: REPEATED_QUERY_PARAM_ERROR });
    }
  }
  return errors;
}
