import { OAuth2Client } from 'google-auth-library';
import { ApiError } from '../../utils/httpError';

/**
 * SCRUM-14 · Verificación del ID token de "Continuar con Google" (Google
 * Identity Services). La firma, la audiencia (nuestro client ID), el emisor
 * (accounts.google.com) y la expiración los valida google-auth-library con
 * las claves públicas de Google. Cualquier fallo → el MISMO 401 (fail-closed).
 */
export const GOOGLE_INVALID_MESSAGE = 'No pudimos verificar tu cuenta de Google. Intenta de nuevo.';

export interface GoogleIdentity {
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
}

export type GoogleVerifier = (credential: string) => Promise<GoogleIdentity>;

export function createGoogleVerifier(clientId: string): GoogleVerifier {
  const client = new OAuth2Client(clientId);
  return async (credential) => {
    let payload;
    try {
      const ticket = await client.verifyIdToken({ idToken: credential, audience: clientId });
      payload = ticket.getPayload();
    } catch {
      throw new ApiError(401, GOOGLE_INVALID_MESSAGE);
    }
    if (!payload || typeof payload.sub !== 'string' || payload.sub.length === 0 || typeof payload.email !== 'string') {
      throw new ApiError(401, GOOGLE_INVALID_MESSAGE);
    }
    return {
      sub: payload.sub,
      email: payload.email,
      emailVerified: payload.email_verified === true,
      name: typeof payload.name === 'string' ? payload.name : null,
    };
  };
}
