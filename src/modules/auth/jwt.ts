import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { ApiError } from '../../utils/httpError';

/**
 * Tokens HS256 firmados con JWT_SECRET (validado fail-fast en `loadEnv`).
 * El claim `type` es obligatorio: un access NUNCA se acepta en /refresh
 * ni un refresh como access.
 */
const HS256 = 'HS256' as const;

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutos
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 días

export interface AccessTokenClaims {
  sub: string;
  email: string;
  type: 'access';
}

export interface RefreshTokenClaims {
  sub: string;
  type: 'refresh';
  /** Emisión en segundos epoch (SCRUM-14: corte de sesiones al vincular Google). */
  iat?: number;
}

export function signAccessToken(user: { userId: string; email: string }, secret: string): string {
  return jwt.sign({ email: user.email, type: 'access' }, secret, {
    algorithm: HS256,
    subject: user.userId,
    expiresIn: '15m',
  });
}

export function signRefreshToken(user: { userId: string }, secret: string): string {
  return jwt.sign({ type: 'refresh' }, secret, {
    algorithm: HS256,
    subject: user.userId,
    expiresIn: '7d',
    // jti hace que CADA emisión sea un token distinto: la rotación en /refresh
    // es real aunque ocurra dentro del mismo segundo (iat tiene granularidad 1s).
    jwtid: randomUUID(),
  });
}

const INVALID_SESSION_MESSAGE = 'Sesión inválida o expirada';

/**
 * Verifica firma, expiración, forma del payload y el claim type='refresh'.
 * Cualquier fallo responde el MISMO 401 (fail-closed, sin distinguir causas).
 */
export function verifyRefreshToken(token: string, secret: string): RefreshTokenClaims {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, secret, { algorithms: [HS256] });
  } catch {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  if (typeof decoded !== 'object' || decoded === null) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  const claims = decoded as { sub?: unknown; type?: unknown; iat?: unknown };
  if (claims.type !== 'refresh' || typeof claims.sub !== 'string' || claims.sub.length === 0) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return typeof claims.iat === 'number'
    ? { sub: claims.sub, type: 'refresh', iat: claims.iat }
    : { sub: claims.sub, type: 'refresh' };
}

/**
 * Verifica firma, expiración, forma del payload y el claim type='access'.
 * Igual que el refresh: fail-closed, cualquier fallo responde el MISMO 401.
 * Un refresh token jamás se acepta como access (y viceversa).
 */
export function verifyAccessToken(token: string, secret: string): AccessTokenClaims {
  let decoded: unknown;
  try {
    decoded = jwt.verify(token, secret, { algorithms: [HS256] });
  } catch {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  if (typeof decoded !== 'object' || decoded === null) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  const claims = decoded as { sub?: unknown; email?: unknown; type?: unknown };
  if (
    claims.type !== 'access' ||
    typeof claims.sub !== 'string' ||
    claims.sub.length === 0 ||
    typeof claims.email !== 'string' ||
    claims.email.length === 0
  ) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return { sub: claims.sub, email: claims.email, type: 'access' };
}
