import { Router, type Request, type RequestHandler, type Response } from 'express';
import { rateLimit } from 'express-rate-limit';
import { ApiError } from '../../utils/httpError';
import { clearRefreshCookie, REFRESH_COOKIE_NAME, setRefreshCookie } from './cookies';
import { AuthService, REGISTER_INVALID_MESSAGE } from './service';
import { validateLogin, validateRegister } from './validation';

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 10;
export const RATE_LIMIT_MESSAGE = 'Demasiados intentos, intenta de nuevo en un minuto';
const INVALID_SESSION_MESSAGE = 'Sesión inválida o expirada';

/** Rate limit 10 req/min por IP en login y register (instancias separadas por ruta). */
function createAuthRateLimiter() {
  return rateLimit({
    windowMs: RATE_LIMIT_WINDOW_MS,
    limit: RATE_LIMIT_MAX,
    legacyHeaders: false,
    handler: (_req, res) => {
      res.status(429).json({ status: 'error', message: RATE_LIMIT_MESSAGE });
    },
  });
}

type AsyncRouteHandler = (req: Request, res: Response) => Promise<void>;

/** Express 4 no captura rechazos async: los reenvía al errorHandler central. */
function asyncHandler(fn: AsyncRouteHandler): RequestHandler {
  return (req, res, next) => {
    fn(req, res).catch(next);
  };
}

export interface AuthRouterOptions {
  jwtSecret: string;
  cookieSecure: boolean;
}

export function authRouter(options: AuthRouterOptions): Router {
  const router = Router();
  const service = new AuthService({ jwtSecret: options.jwtSecret });
  const registerLimiter = createAuthRateLimiter();
  const loginLimiter = createAuthRateLimiter();

  router.post('/register', registerLimiter, asyncHandler(async (req, res) => {
    const { errors, value } = validateRegister(req.body);
    if (value === null) {
      throw new ApiError(400, REGISTER_INVALID_MESSAGE, errors);
    }
    const { user, accessToken, refreshToken } = await service.register(value);
    setRefreshCookie(res, refreshToken, options.cookieSecure);
    res.status(201).json({ status: 'success', data: { user, accessToken } });
  }));

  router.post('/login', loginLimiter, asyncHandler(async (req, res) => {
    const { errors, value } = validateLogin(req.body);
    if (value === null) {
      throw new ApiError(400, 'Datos de inicio de sesión inválidos', errors);
    }
    const { user, accessToken, refreshToken } = await service.login(value);
    setRefreshCookie(res, refreshToken, options.cookieSecure);
    res.status(200).json({ status: 'success', data: { user, accessToken } });
  }));

  router.post('/refresh', asyncHandler(async (req, res) => {
    const token = req.cookies?.[REFRESH_COOKIE_NAME];
    if (typeof token !== 'string' || token.length === 0) {
      throw new ApiError(401, INVALID_SESSION_MESSAGE);
    }
    const { accessToken, refreshToken } = await service.refresh(token);
    setRefreshCookie(res, refreshToken, options.cookieSecure);
    res.status(200).json({ status: 'success', data: { accessToken } });
  }));

  // Idempotente: siempre 204 y borra la cookie (exista o no).
  router.post('/logout', (_req, res) => {
    clearRefreshCookie(res, options.cookieSecure);
    res.status(204).end();
  });

  return router;
}
