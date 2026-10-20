import type { Response } from 'express';

/**
 * Cookie del refresh token (httpOnly, jamás accesible desde JS).
 * Prod (frontend en otro dominio): Secure + SameSite=None.
 * Dev (localhost, mismo host distinto puerto): SameSite=Lax.
 */
export const REFRESH_COOKIE_NAME = 'refreshToken';
export const REFRESH_COOKIE_PATH = '/api/auth';
export const REFRESH_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 604800

function cookieAttributes(secure: boolean, maxAge: number, expires?: string): string {
  const attributes = ['HttpOnly', `Path=${REFRESH_COOKIE_PATH}`, `Max-Age=${maxAge}`];
  if (expires) {
    attributes.push(`Expires=${expires}`);
  }
  if (secure) {
    attributes.push('Secure', 'SameSite=None');
  } else {
    attributes.push('SameSite=Lax');
  }
  return attributes.join('; ');
}

export function setRefreshCookie(res: Response, token: string, secure: boolean): void {
  const attributes = cookieAttributes(secure, REFRESH_COOKIE_MAX_AGE_SECONDS);
  res.setHeader('Set-Cookie', `${REFRESH_COOKIE_NAME}=${token}; ${attributes}`);
}

export function clearRefreshCookie(res: Response, secure: boolean): void {
  const attributes = cookieAttributes(secure, 0, new Date(0).toUTCString());
  res.setHeader('Set-Cookie', `${REFRESH_COOKIE_NAME}=; ${attributes}`);
}
