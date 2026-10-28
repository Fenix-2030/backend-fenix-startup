import type { Express } from 'express';
import type { Response } from 'supertest';
import { createApp } from '../../src/app';
import type { GoogleVerifier } from '../../src/modules/auth/google';

export const TEST_JWT_SECRET = 'test-jwt-secret-for-scrum-13-con-mas-de-32-caracteres';

export const VALID_EMAIL = 'capitan@fenix.app';
export const VALID_PASSWORD = 'password123';
export const VALID_NOMBRE = 'Capitán Fénix';

/** App de test con secreto JWT fijo y CORS de dev. Limiter fresco por instancia. */
export function createTestApp(
  options: { cookieSecure?: boolean; trustProxy?: number; googleVerifier?: GoogleVerifier | null } = {},
): Express {
  return createApp({
    jwtSecret: TEST_JWT_SECRET,
    cookieSecure: options.cookieSecure ?? false,
    corsOrigins: ['http://localhost:5173'],
    trustProxy: options.trustProxy,
    googleVerifier: options.googleVerifier ?? null,
  });
}

/** Devuelve la cabecera Set-Cookie completa del response (falla si no existe). */
export function getSetCookieHeader(res: Response): string {
  const setCookie = res.headers['set-cookie'];
  const header = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  if (typeof header !== 'string') {
    throw new Error('Set-Cookie header ausente en la respuesta');
  }
  return header;
}

/** Extrae el valor del cookie refreshToken de la cabecera Set-Cookie. */
export function getRefreshTokenFromCookie(res: Response): string {
  const match = /refreshToken=([^;]+)/.exec(getSetCookieHeader(res));
  if (!match) {
    throw new Error('Cookie refreshToken ausente en Set-Cookie');
  }
  return match[1];
}
