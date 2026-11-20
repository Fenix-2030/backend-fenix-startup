import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { ApiError } from '../../utils/httpError';
import { asyncHandler } from '../../utils/asyncHandler';
import { parseIdParam } from '../../utils/validation';
import { inviteNotFound, isInviteTokenShape } from './rules';
import { InvitesService, type InvitesServiceOptions } from './service';

const INVALID_TEAM_ID_MESSAGE = 'El id del equipo es inválido';
/** Mismo patrón que teams/routes: los ids de equipo son cuids. */
const TEAM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export const INVITES_RATE_LIMIT_WINDOW_MS = 60_000;
/** Vista pública: 30/min por IP (sin sesión no hay otra clave). */
export const INVITE_VIEW_RATE_LIMIT = 30;
/** Aceptar: 10/min por usuario. */
export const INVITE_ACCEPT_RATE_LIMIT = 10;
/** Crear/rotar el enlace: 10/min por usuario. */
export const INVITE_MANAGE_RATE_LIMIT = 10;
export const INVITES_RATE_LIMIT_MESSAGE = 'Vas muy rápido. Espera un minuto y vuelve a intentarlo.';

export interface InvitesRouterOptions extends InvitesServiceOptions {
  jwtSecret: string;
}

/** requireAuth ya garantiza req.user; este helper es defensivo (fail-closed). */
export function authenticatedUserId(req: Request): string {
  if (!req.user) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return req.user.userId;
}

function rateLimitHandler(_req: Request, res: Response): void {
  res.status(429).json({ status: 'error', message: INVITES_RATE_LIMIT_MESSAGE });
}

/** Por IP (clave por defecto de express-rate-limit; respeta `trust proxy`). Store en memoria, como auth. */
function createIpRateLimiter(limit: number): RequestHandler {
  return rateLimit({ windowMs: INVITES_RATE_LIMIT_WINDOW_MS, limit, legacyHeaders: false, handler: rateLimitHandler });
}

/** Por USUARIO (va después de requireAuth), como el muro. */
function createUserRateLimiter(limit: number): RequestHandler {
  return rateLimit({
    windowMs: INVITES_RATE_LIMIT_WINDOW_MS,
    limit,
    legacyHeaders: false,
    keyGenerator: (req) => `user:${authenticatedUserId(req)}`,
    handler: rateLimitHandler,
  });
}

function parseTeamId(raw: string): string {
  return parseIdParam(raw, TEAM_ID_PATTERN, INVALID_TEAM_ID_MESSAGE);
}

/**
 * Un token con otra forma no puede existir: mismo 404 `INVITE_NOT_FOUND` que
 * uno inexistente, sin consultar la base (ni un 400 que distinga los casos).
 */
function parseInviteToken(raw: string): string {
  if (!isInviteTokenShape(raw)) {
    throw inviteNotFound();
  }
  return raw;
}

/** El token viaja en la URL o en el cuerpo: ninguna respuesta de estas rutas se cachea. */
function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.set('Cache-Control', 'no-store');
  next();
}

/**
 * Rutas del CAPITÁN (SCRUM-193, contrato SCRUM-192 §1), montadas en
 * /api/teams ANTES de `teamsRouter`: solo atienden `/:teamId/invite-link…` y
 * todo lo demás sigue de largo al router de equipos. Requieren access token
 * (Bearer), igual que /api/teams. Envelope `{ status: 'success', data }`.
 */
export function teamInviteLinkRouter(options: InvitesRouterOptions): Router {
  const router = Router();
  const service = new InvitesService(options);
  const auth = requireAuth(options.jwtSecret);
  const manageLimiter = createUserRateLimiter(INVITE_MANAGE_RATE_LIMIT);
  // Las tres respuestas llevan el token: tampoco se cachean (review de seguridad, B1). Se aplica
  // por ruta y no con `router.use`, para no agregar la cabecera a las demás rutas de /api/teams.
  const guards = [noStore, auth];

  // GET /api/teams/:teamId/invite-link → 200 { link: InviteLink|null, joined: [{ userId, name, joinedAt }] }
  router.get('/:teamId/invite-link', guards, asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const view = await service.getForCaptain(authenticatedUserId(req), teamId);
    res.status(200).json({ status: 'success', data: view });
  }));

  // POST /api/teams/:teamId/invite-link → 200 InviteLink (el vigente si existe; si no, crea uno)
  router.post('/:teamId/invite-link', guards, manageLimiter, asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const link = await service.createOrGet(authenticatedUserId(req), teamId);
    res.status(200).json({ status: 'success', data: link });
  }));

  // POST /api/teams/:teamId/invite-link/rotate → 200 InviteLink (anula el anterior y crea otro)
  router.post('/:teamId/invite-link/rotate', guards, manageLimiter, asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const link = await service.rotate(authenticatedUserId(req), teamId);
    res.status(200).json({ status: 'success', data: link });
  }));

  return router;
}

/**
 * Rutas por TOKEN (SCRUM-193), montadas en /api/invites. La vista es PÚBLICA
 * (sin sesión, rate limit por IP); aceptar requiere access token (401 si no) y
 * tiene rate limit por usuario. Sin cookie de sesión en estas rutas (Bearer),
 * así que no aplica CSRF por cookie. Errores del contrato en `errors[0].code`.
 */
export function invitesRouter(options: InvitesRouterOptions): Router {
  const router = Router();
  const service = new InvitesService(options);
  const viewLimiter = createIpRateLimiter(INVITE_VIEW_RATE_LIMIT);
  const acceptLimiter = createUserRateLimiter(INVITE_ACCEPT_RATE_LIMIT);

  router.use(noStore);

  // GET /api/invites/:token → 200 { team, invitedBy, nextMatch, expiresAt, slotsLeft }
  router.get('/:token', viewLimiter, asyncHandler(async (req: Request, res: Response) => {
    const view = await service.getPublic(parseInviteToken(req.params.token));
    res.status(200).json({ status: 'success', data: view });
  }));

  // POST /api/invites/:token/accept → 200 { teamId, alreadyMember }
  router.post(
    '/:token/accept',
    requireAuth(options.jwtSecret),
    acceptLimiter,
    asyncHandler(async (req: Request, res: Response) => {
      const result = await service.accept(authenticatedUserId(req), parseInviteToken(req.params.token));
      res.status(200).json({ status: 'success', data: result });
    }),
  );

  return router;
}
