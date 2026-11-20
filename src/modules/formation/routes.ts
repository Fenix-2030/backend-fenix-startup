import { Router, type NextFunction, type Request, type Response } from 'express';
import { requireAuth } from '../../middleware/requireAuth';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/httpError';
import { parseIdParam } from '../../utils/validation';
import { authenticatedUserId, createUserRateLimiter } from '../posts/routes';
import { FormationService } from './service';
import {
  FORMATION_INVALID_MESSAGE,
  FORMATION_QUERY_INVALID_MESSAGE,
  validateNoQuery,
  validateSaveFormation,
} from './validation';

const INVALID_TEAM_ID_MESSAGE = 'El id del equipo es inválido';
/** Mismo patrón que teams/routes: los ids de equipo son cuids. */
const TEAM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/** Guardar la formación: 20/min por usuario (la pantalla guarda con un botón). */
export const FORMATION_WRITE_RATE_LIMIT = 20;

export interface FormationRouterOptions {
  jwtSecret: string;
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  next();
}

function rejectQuery(req: Request): void {
  const errors = validateNoQuery(req.query);
  if (errors.length > 0) {
    throw new ApiError(400, FORMATION_QUERY_INVALID_MESSAGE, errors);
  }
}

/**
 * Pizarra táctica (SCRUM-203). Montado en /api/teams ANTES de `teamsRouter`:
 * solo atiende `/:teamId/formation`. Bearer obligatorio; envelope
 * `{ status: 'success', data }` con `data` = formación o `null`.
 */
export function teamFormationRouter(options: FormationRouterOptions): Router {
  const router = Router();
  const service = new FormationService();
  const guards = [noStore, requireAuth(options.jwtSecret)];
  const writeLimiter = createUserRateLimiter(FORMATION_WRITE_RATE_LIMIT);

  // GET /api/teams/:teamId/formation → 200 { format, base, slots: [{ index, pos, x, y, userId }], updatedAt } | null
  router.get('/:teamId/formation', guards, asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseIdParam(req.params.teamId, TEAM_ID_PATTERN, INVALID_TEAM_ID_MESSAGE);
    rejectQuery(req);
    const data = await service.get(authenticatedUserId(req), teamId);
    res.status(200).json({ status: 'success', data });
  }));

  // PUT /api/teams/:teamId/formation { format, base, slots: [{ x, y, userId }] } → 200 (mismo shape)
  router.put('/:teamId/formation', guards, writeLimiter, asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseIdParam(req.params.teamId, TEAM_ID_PATTERN, INVALID_TEAM_ID_MESSAGE);
    rejectQuery(req);
    const { errors, value } = validateSaveFormation(req.body);
    if (value === null) {
      throw new ApiError(400, FORMATION_INVALID_MESSAGE, errors);
    }
    const data = await service.save(authenticatedUserId(req), teamId, value);
    res.status(200).json({ status: 'success', data });
  }));

  return router;
}
