import { Router, type Request, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { ApiError } from '../../utils/httpError';
import { asyncHandler } from '../../utils/asyncHandler';
import { parseIdParam } from '../../utils/validation';
import { PostsService } from './service';
import {
  ID_PATTERN,
  validateCommentsQuery,
  validateCreateComment,
  validateCreatePost,
  validateFeedQuery,
} from './validation';

const POST_INVALID_MESSAGE = 'Datos de publicación inválidos';
const FEED_QUERY_INVALID_MESSAGE = 'Parámetros del muro inválidos';
const INVALID_POST_ID_MESSAGE = 'El id de la publicación es inválido';
const INVALID_COMMENT_ID_MESSAGE = 'El id del comentario es inválido';
const COMMENT_INVALID_MESSAGE = 'Datos de comentario inválidos';
const COMMENTS_QUERY_INVALID_MESSAGE = 'Parámetros de comentarios inválidos';

export const POSTS_RATE_LIMIT_WINDOW_MS = 60_000;
/** Contrato: crear publicación 10/min por usuario. */
export const CREATE_POST_RATE_LIMIT = 10;
/** Contrato: comentar 20/min por usuario (SCRUM-171). */
export const CREATE_COMMENT_RATE_LIMIT = 20;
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
 * Muro (SCRUM-170 publicaciones, SCRUM-171 cheers y comentarios; contrato congelado de la épica SCRUM-169). Montado en
 * /api/posts. TODOS los endpoints requieren access token (Bearer): igual que
 * /api/teams, no hay cookie de sesión en estas rutas, así que no aplica CSRF
 * por cookie. Envelope `{ status: 'success', data }` / `{ status: 'error', … }`.
 */
export function postsRouter(options: PostsRouterOptions): Router {
  const router = Router();
  const service = new PostsService();
  const createPostLimiter = createUserRateLimiter(CREATE_POST_RATE_LIMIT);
  const createCommentLimiter = createUserRateLimiter(CREATE_COMMENT_RATE_LIMIT);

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

  // SCRUM-195 · GET /api/posts/:postId → 200 PostView (404 si no existe o no es visible)
  router.get('/:postId', asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    const post = await service.getOne(authenticatedUserId(req), postId);
    res.status(200).json({ status: 'success', data: post });
  }));

  // DELETE /api/posts/:postId → 204 (404 si no es visible, 403 si no puede borrar)
  router.delete('/:postId', asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    await service.remove(authenticatedUserId(req), postId);
    res.status(204).end();
  }));

  // SCRUM-171 · PUT /api/posts/:postId/cheer → 200 { cheersCount, cheeredByMe: true } (idempotente)
  router.put('/:postId/cheer', asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    const state = await service.cheer(authenticatedUserId(req), postId);
    res.status(200).json({ status: 'success', data: state });
  }));

  // SCRUM-171 · DELETE /api/posts/:postId/cheer → 200 { cheersCount, cheeredByMe: false } (idempotente)
  router.delete('/:postId/cheer', asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    const state = await service.uncheer(authenticatedUserId(req), postId);
    res.status(200).json({ status: 'success', data: state });
  }));

  // SCRUM-171 · GET /api/posts/:postId/comments?limit=&cursor= → 200 { items: CommentView[], nextCursor } (asc)
  router.get('/:postId/comments', asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    const { errors, value } = validateCommentsQuery(req.query);
    if (value === null) {
      throw new ApiError(400, COMMENTS_QUERY_INVALID_MESSAGE, errors);
    }
    const page = await service.listComments(authenticatedUserId(req), postId, value);
    res.status(200).json({ status: 'success', data: page });
  }));

  // SCRUM-171 · POST /api/posts/:postId/comments → 201 CommentView
  router.post('/:postId/comments', createCommentLimiter, asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    const { errors, value } = validateCreateComment(req.body);
    if (value === null) {
      throw new ApiError(400, COMMENT_INVALID_MESSAGE, errors);
    }
    const comment = await service.createComment(authenticatedUserId(req), postId, value);
    res.status(201).json({ status: 'success', data: comment });
  }));

  // SCRUM-171 · DELETE /api/posts/:postId/comments/:commentId → 204
  router.delete('/:postId/comments/:commentId', asyncHandler(async (req: Request, res: Response) => {
    const postId = parsePostId(req.params.postId);
    const commentId = parseIdParam(req.params.commentId, ID_PATTERN, INVALID_COMMENT_ID_MESSAGE);
    await service.removeComment(authenticatedUserId(req), postId, commentId);
    res.status(204).end();
  }));

  return router;
}
