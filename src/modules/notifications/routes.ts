import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../../middleware/requireAuth';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/httpError';
import { authenticatedUserId, createUserRateLimiter } from '../../utils/rateLimit';
import { NotificationsService } from './service';
import { validateListQuery, validateMarkRead } from './validation';

const LIST_QUERY_INVALID_MESSAGE = 'Parámetros de notificaciones inválidos';
const READ_INVALID_MESSAGE = 'Datos de lectura inválidos';

/**
 * Lecturas (listado + contador) por usuario y minuto. El frontend consulta el
 * contador al cargar, al volver a la pestaña y cada 60 s: 120 deja margen para
 * varias pestañas y para paginar la lista.
 */
export const NOTIFICATIONS_READ_RATE_LIMIT = 120;
/** Marcar leídas, por usuario y minuto. */
export const NOTIFICATIONS_MARK_RATE_LIMIT = 60;

export interface NotificationsRouterOptions {
  jwtSecret: string;
}

/**
 * Notificaciones (SCRUM-195; contrato de la épica SCRUM-192, §2). Montado en
 * /api/notifications. TODOS los endpoints requieren access token (Bearer), como
 * /api/posts: no hay cookie de sesión en estas rutas, así que no aplica CSRF
 * por cookie. Envelope `{ status: 'success', data }` / `{ status: 'error', … }`.
 * Rate limit por usuario (mismo mecanismo y mismas limitaciones que el Muro:
 * store en memoria del proceso).
 */
export function notificationsRouter(options: NotificationsRouterOptions): Router {
  const router = Router();
  const service = new NotificationsService();
  const readLimiter = createUserRateLimiter(NOTIFICATIONS_READ_RATE_LIMIT);
  const markLimiter = createUserRateLimiter(NOTIFICATIONS_MARK_RATE_LIMIT);

  router.use(requireAuth(options.jwtSecret));

  // GET /api/notifications?cursor=&limit=&category= → 200 { items: Notification[], nextCursor }
  router.get('/', readLimiter, asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateListQuery(req.query);
    if (value === null) {
      throw new ApiError(400, LIST_QUERY_INVALID_MESSAGE, errors);
    }
    const page = await service.list(authenticatedUserId(req), value);
    res.status(200).json({ status: 'success', data: page });
  }));

  // GET /api/notifications/unread-count → 200 { total, byCategory: { partidos, muro, equipo } }
  router.get('/unread-count', readLimiter, asyncHandler(async (req: Request, res: Response) => {
    const count = await service.unreadCount(authenticatedUserId(req));
    res.status(200).json({ status: 'success', data: count });
  }));

  // POST /api/notifications/read { ids?: string[] } → 204 (sin ids = todas). Idempotente.
  router.post('/read', markLimiter, asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateMarkRead(req.body);
    if (value === null) {
      throw new ApiError(400, READ_INVALID_MESSAGE, errors);
    }
    await service.markRead(authenticatedUserId(req), value);
    res.status(204).end();
  }));

  return router;
}
