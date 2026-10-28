import { Router, type Request, type Response } from 'express';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/httpError';
import { USER_COMUNAS_INVALID_MESSAGE, UsersService } from './service';
import { validateReplaceComunas } from './validation';

export interface UsersRouterOptions {
  jwtSecret: string;
}

/** requireAuth ya garantiza req.user; este helper es defensivo (fail-closed). */
function authenticatedUserId(req: Request): string {
  if (!req.user) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return req.user.userId;
}

/**
 * Rutas del usuario autenticado (SCRUM-45). Montadas en /api/users.
 * TODOS los endpoints requieren access token válido.
 */
export function usersRouter(options: UsersRouterOptions): Router {
  const router = Router();
  const service = new UsersService();

  router.use(requireAuth(options.jwtSecret));

  // GET /users/me → 200 { user: { id, email, nombre, createdAt, comunas } }
  router.get('/me', asyncHandler(async (req: Request, res: Response) => {
    const data = await service.getMe(authenticatedUserId(req));
    res.status(200).json({ status: 'success', data });
  }));

  // PUT /users/me/comunas { comunaIds } → reemplaza → 200 (mismo shape que GET /me)
  router.put('/me/comunas', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateReplaceComunas(req.body);
    if (value === null) {
      throw new ApiError(400, USER_COMUNAS_INVALID_MESSAGE, errors);
    }
    const data = await service.replaceComunas(authenticatedUserId(req), value.comunaIds);
    res.status(200).json({ status: 'success', data });
  }));

  return router;
}
