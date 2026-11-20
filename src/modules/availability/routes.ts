import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from '../../middleware/requireAuth';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/httpError';
import { parseIdParam } from '../../utils/validation';
import { authenticatedUserId, createUserRateLimiter } from '../../utils/rateLimit';
import { AvailabilityService } from './service';
import {
  AVAILABILITY_INVALID_MESSAGE,
  AVAILABILITY_QUERY_INVALID_MESSAGE,
  validateNoQuery,
  validateReplaceAvailability,
} from './validation';

const INVALID_TEAM_ID_MESSAGE = 'El id del equipo es inválido';
/** Mismo patrón que teams/routes: los ids de equipo son cuids. */
const TEAM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Guardar la disponibilidad: 20/min por usuario (la pantalla guarda con un
 * botón, no en cada toque). Mismo mecanismo y mismas limitaciones que el Muro:
 * `express-rate-limit` con store en memoria del proceso y ventana de 60 s.
 */
export const AVAILABILITY_WRITE_RATE_LIMIT = 20;

export interface AvailabilityRouterOptions {
  jwtSecret: string;
}

/** Dato personal: ninguna respuesta de estas rutas se guarda en cachés (del navegador o intermedias). */
function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  next();
}

/** Ninguna de las tres rutas acepta query string (contrato: query estricto → 400). */
function rejectQuery(req: Request): void {
  const errors = validateNoQuery(req.query);
  if (errors.length > 0) {
    throw new ApiError(400, AVAILABILITY_QUERY_INVALID_MESSAGE, errors);
  }
}

/**
 * Disponibilidad PROPIA (SCRUM-224, contrato de gestión deportiva §3). Montado
 * en /api/users ANTES de `usersRouter`: solo atiende `/me/availability` y todo
 * lo demás sigue de largo. Requiere access token (Bearer), como /api/users; el
 * usuario sale SIEMPRE del token. Envelope `{ status: 'success', data }`.
 * Los guards van por ruta (no con `router.use`) para no tocar las demás rutas
 * de /api/users.
 */
export function userAvailabilityRouter(options: AvailabilityRouterOptions): Router {
  const router = Router();
  const service = new AvailabilityService();
  const guards = [noStore, requireAuth(options.jwtSecret)];
  const writeLimiter = createUserRateLimiter(AVAILABILITY_WRITE_RATE_LIMIT);

  // GET /api/users/me/availability → 200 { slots: [{ day, slot }], updatedAt: string | null }
  router.get('/me/availability', guards, asyncHandler(async (req: Request, res: Response) => {
    rejectQuery(req);
    const data = await service.getMine(authenticatedUserId(req));
    res.status(200).json({ status: 'success', data });
  }));

  // PUT /api/users/me/availability { slots: [{ day, slot }] } → reemplaza todo → 200 (mismo shape que el GET)
  router.put('/me/availability', guards, writeLimiter, asyncHandler(async (req: Request, res: Response) => {
    rejectQuery(req);
    const { errors, value } = validateReplaceAvailability(req.body);
    if (value === null) {
      throw new ApiError(400, AVAILABILITY_INVALID_MESSAGE, errors);
    }
    const data = await service.replaceMine(authenticatedUserId(req), value.slots);
    res.status(200).json({ status: 'success', data });
  }));

  return router;
}

/**
 * Resumen de disponibilidad del EQUIPO (SCRUM-224). Montado en /api/teams
 * ANTES de `teamsRouter`: solo atiende `/:teamId/availability`. Cualquier
 * miembro actual; quien no lo es recibe el mismo 404 que un equipo inexistente.
 */
export function teamAvailabilityRouter(options: AvailabilityRouterOptions): Router {
  const router = Router();
  const service = new AvailabilityService();
  const guards = [noStore, requireAuth(options.jwtSecret)];

  // GET /api/teams/:teamId/availability →
  //   200 { membersTotal, membersAnswered, slots: [{ day, slot, count, members: [{ userId, name }] | null }] }
  router.get('/:teamId/availability', guards, asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseIdParam(req.params.teamId, TEAM_ID_PATTERN, INVALID_TEAM_ID_MESSAGE);
    rejectQuery(req);
    const data = await service.getTeamSummary(authenticatedUserId(req), teamId);
    res.status(200).json({ status: 'success', data });
  }));

  return router;
}
