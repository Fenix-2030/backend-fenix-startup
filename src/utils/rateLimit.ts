import type { Request, RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import { INVALID_SESSION_MESSAGE } from '../middleware/requireAuth';
import { ApiError } from './httpError';

/**
 * SCRUM-231 (follow-up 6) · Helpers compartidos de rutas autenticadas. Antes vivían en
 * `modules/posts/routes` (Muro) y los importaban asistencia, convocatoria, disponibilidad y
 * notificaciones; además había copias en equipos, canchas, partidos, usuarios e invitaciones.
 */

/** Ventana de los rate limits por usuario: 1 minuto. */
export const USER_RATE_LIMIT_WINDOW_MS = 60_000;
/** Texto del 429 por usuario (no es propio del Muro: lo usan todos los módulos). */
export const USER_RATE_LIMIT_MESSAGE = 'Vas muy rápido. Espera un minuto y vuelve a intentarlo.';

/** requireAuth ya garantiza req.user; este helper es defensivo (fail-closed). */
export function authenticatedUserId(req: Request): string {
  if (!req.user) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return req.user.userId;
}

/**
 * Rate limit por USUARIO (va después de requireAuth), mismo mecanismo `express-rate-limit` que
 * auth. Store en memoria del proceso: con varios dynos el límite efectivo es N × límite (SCRUM-174).
 */
export function createUserRateLimiter(
  limit: number,
  { windowMs = USER_RATE_LIMIT_WINDOW_MS, message = USER_RATE_LIMIT_MESSAGE } = {},
): RequestHandler {
  return rateLimit({
    windowMs,
    limit,
    legacyHeaders: false,
    keyGenerator: (req) => `user:${authenticatedUserId(req)}`,
    handler: (_req, res) => {
      res.status(429).json({ status: 'error', message });
    },
  });
}
