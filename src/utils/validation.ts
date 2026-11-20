import { ApiError } from './httpError';
import type { FieldError } from './httpError';

/**
 * SCRUM-100: helpers de validación compartidos por los módulos (antes copiados
 * en cada `validation.ts` / `routes.ts`). Refactor puro: mismo comportamiento.
 */

/**
 * SCRUM-93 (DECISIÓN del founder 2026-11-04): horizonte de fechas aceptadas
 * en validación, 1 año. `startAt` de un partido nuevo ≤ now + N días;
 * `from` de la ocupación de canchas en [hoy − N, hoy + N] (America/Santiago).
 * No se aplica a partidos ya existentes ni a bloqueos de cancha.
 */
export const MAX_DATE_HORIZON_DAYS = 365;
export const DAY_MS = 86_400_000;

/** Resultado de validar un body/query: o `errors` o `value`. */
export interface ValidationResult<T> {
  errors: FieldError[];
  value: T | null;
}

/** Body/query como objeto plano; cualquier otra cosa (null, string, undefined) → `{}`. */
export function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

/** Las URLs solo se VALIDAN (protocolo http/https); el BE nunca las fetchea (anti-SSRF). */
export function isHttpUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return url.protocol === 'http:' || url.protocol === 'https:';
}

/** Valida el formato de un id de ruta; si no coincide con `pattern` → `ApiError(400, message)`. */
export function parseIdParam(raw: string, pattern: RegExp, message: string): string {
  if (!pattern.test(raw)) {
    throw new ApiError(400, message);
  }
  return raw;
}
