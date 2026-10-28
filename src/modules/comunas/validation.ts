import type { FieldError } from '../../utils/httpError';

/**
 * Validación COMPARTIDA de `comunaIds` (SCRUM-45, wire-contract punto 2): la
 * usan register, PUT /users/me/comunas, POST /teams y PATCH /teams/:id.
 *
 * Esta función valida solo la FORMA (síncrona, sin base): array de 1 a 5
 * strings, sin duplicados, cada id con forma de slug. Que cada id exista en
 * el catálogo lo verifica `resolveComunas` (comunas/service) DENTRO de la
 * transacción que escribe, con el mismo campo y mensaje.
 */
export const COMUNAS_MIN = 1;
export const COMUNAS_MAX = 5;

/** Forma de un id de comuna (slug ascii en minúsculas). */
export const COMUNA_ID_PATTERN = /^[a-z0-9-]{1,64}$/;
const COMUNA_ID_REFLECT_MAX_LENGTH = 64;

export const COMUNAS_FIELD = 'comunaIds';
export const COMUNAS_COUNT_ERROR = 'Elige entre 1 y 5 comunas';
export const COMUNAS_DUPLICATE_ERROR = 'Hay comunas repetidas';
export const COMUNA_INVALID_ERROR = 'Comuna inválida';

/**
 * Mensaje de "comuna inválida". El id se recorta a 64 caracteres y solo se
 * refleja si (ya recortado) cumple `^[a-z0-9-]{1,64}$`; si no —o si no es un
 * string— el mensaje va sin id (nunca se refleja input arbitrario).
 */
export function comunaInvalidMessage(raw: unknown): string {
  if (typeof raw !== 'string') {
    return COMUNA_INVALID_ERROR;
  }
  const trimmed = raw.slice(0, COMUNA_ID_REFLECT_MAX_LENGTH);
  return COMUNA_ID_PATTERN.test(trimmed) ? `${COMUNA_INVALID_ERROR}: ${trimmed}` : COMUNA_INVALID_ERROR;
}

function invalid(message: string): { errors: FieldError[]; value: null } {
  return { errors: [{ field: COMUNAS_FIELD, message }], value: null };
}

/**
 * Valida la forma de `comunaIds`. Se reporta UN error (el primero que falla,
 * en este orden): no-array o fuera de 1..5 → cantidad; elemento no-string →
 * inválida; duplicados → repetidas; id sin forma de slug → inválida.
 */
export function validateComunaIds(raw: unknown): { errors: FieldError[]; value: string[] | null } {
  if (!Array.isArray(raw) || raw.length < COMUNAS_MIN || raw.length > COMUNAS_MAX) {
    return invalid(COMUNAS_COUNT_ERROR);
  }
  const nonString = raw.find((item) => typeof item !== 'string');
  if (nonString !== undefined) {
    return invalid(COMUNA_INVALID_ERROR);
  }
  const ids = raw as string[];
  if (new Set(ids).size !== ids.length) {
    return invalid(COMUNAS_DUPLICATE_ERROR);
  }
  const malformed = ids.find((id) => !COMUNA_ID_PATTERN.test(id));
  if (malformed !== undefined) {
    return invalid(comunaInvalidMessage(malformed));
  }
  return { errors: [], value: [...ids] };
}

/**
 * `comunaIds` OPCIONAL (register, POST /teams): ausente (`undefined`) → sin
 * error y `present: false`; cualquier otro valor (incluido `null`) se valida.
 */
export function validateOptionalComunaIds(raw: unknown): {
  errors: FieldError[];
  present: boolean;
  value: string[] | null;
} {
  if (raw === undefined) {
    return { errors: [], present: false, value: null };
  }
  return { ...validateComunaIds(raw), present: true };
}
