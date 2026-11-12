import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { ApiError } from '../../utils/httpError';
import { asyncHandler } from '../../utils/asyncHandler';
import { parseIdParam } from '../../utils/validation';
import { PostsService } from './service';
import { ID_PATTERN, validateCreatePost, validateFeedQuery } from './validation';

const POST_INVALID_MESSAGE = 'Datos de publicación inválidos';
const FEED_QUERY_INVALID_MESSAGE = 'Parámetros del muro inválidos';
const INVALID_POST_ID_MESSAGE = 'El id de la publicación es inválido';

export const POSTS_RATE_LIMIT_WINDOW_MS = 60_000;
/** Contrato: crear publicación 10/min por usuario. */
export const CREATE_POST_RATE_LIMIT = 10;
export const POSTS_RATE_LIMIT_MESSAGE = 'Vas muy rápido. Espera un minuto y vuelve a intentarlo.';

export interface PostsRouterOptions {
  jwtSecret: string;
}

/** requireAuth ya garantiza req.user; este helper es defensivo (fail-closed). */
export function authenticatedUserId(req: Request): string {
  if (!req.user) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return req.user.userId;
}

export function parsePostId(raw: string): string {
  return parseIdParam(raw, ID_PATTERN, INVALID_POST_ID_MESSAGE);
}

/**
 * Rate limit por USUARIO (va después de requireAuth), mismo mecanismo
 * `express-rate-limit` que auth. Store en memoria del proceso, igual que auth:
 * con varios dynos el límite efectivo es N × límite (ver PR).
 */
export function createUserRateLimiter(limit: number) {
  return rateLimit({
    windowMs: POSTS_RATE_LIMIT_WINDOW_MS,
    limit,
    legacyHeaders: false,
    keyGenerator: (req) => `user:${authenticatedUserId(req)}`,
    handler: (_req, res) => {
      res.status(429).json({ status: 'error', message: POSTS_RATE_LIMIT_MESSAGE });
    },
  });
}

/**
 * Muro (SCRUM-170, contrato congelado de la épica SCRUM-169). Montado en
 * /api/posts. TODOS los endpoints requieren access token (Bearer): igual que
 * /api/teams, no hay cookie de sesión en estas rutas, así que no aplica CSRF
 * por cookie. Envelope `{ status: 'success', data }` / `{ status: 'error', … }`.
 */
export function postsRouter(options: PostsRouterOptions): Router {
  const router = Router();
  const service = new PostsService();
  const createPostLimiter = createUserRateLimiter(CREATE_POST_RATE_LIMIT);

  router.use(requireAuth(options.jwtSecret));

  // GET /api/posts?filter=&limit=&cursor= → 200 { items: PostView[], nextCursor }
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateFeedQuery(req.query);
    if (value === null) {
      throw new ApiError(400, FEED_QUERY_INVALID_MESSAGE, errors);
    }
    const page = await service.list(authenticatedUserId(req), value);
    res.status(200).json({ status: 'success', data: page });
  }));

  // POST /api/posts → 201 PostView
  router.post('/', createPostLimiter, asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateCreatePost(req.body);
    if (value === null) {
      throw new ApiError(400, POST_INVALID_MESSAGE, errors);
    }
    const post = await service.create(authenticatedUserId(req), value);
    res.status(201).json({ status: 'success', data: post });
  }));

  // DELETE /api/posts/:postId → 204 (404 si no es visible, 403 si no puede borrar)
  router.delete('/:postId', asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    await service.remove(authenticatedUserId(req), postId);
    res.status(204).end();
  }));

  return router;
}
