import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { verifyAccessToken } from '../modules/auth/jwt';
import { ApiError } from '../utils/httpError';

export const INVALID_SESSION_MESSAGE = 'Sesión inválida o expirada';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Usuario autenticado por requireAuth (ausente si el request no pasó el middleware). */
      user?: { userId: string; email: string };
    }
  }
}

/**
 * Middleware de autenticación para endpoints protegidos: valida el access
 * token JWT del header `Authorization: Bearer <token>`. Fail-closed: token
 * ausente, malformado, expirado, mal firmado o de tipo incorrecto (refresh)
 * responden el MISMO 401, sin distinguir causas.
 */
export function requireAuth(jwtSecret: string): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      throw new ApiError(401, INVALID_SESSION_MESSAGE);
    }
    const token = header.slice('Bearer '.length).trim();
    if (token.length === 0) {
      throw new ApiError(401, INVALID_SESSION_MESSAGE);
    }
    const claims = verifyAccessToken(token, jwtSecret);
    req.user = { userId: claims.sub, email: claims.email };
    next();
  };
}
