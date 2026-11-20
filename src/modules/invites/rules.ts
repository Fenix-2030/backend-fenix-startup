import { randomBytes } from 'node:crypto';
import { ApiError } from '../../utils/httpError';
import { DAY_MS } from '../../utils/validation';

/**
 * Reglas puras de la invitación por enlace (SCRUM-193, contrato de la épica
 * SCRUM-192 §1): token, vigencia, cupos y errores con código.
 */

/** Vigencia del enlace (contrato): 7 días desde su creación. */
export const INVITE_TTL_DAYS = 7;
export const INVITE_TTL_MS = INVITE_TTL_DAYS * DAY_MS;

/** Entropía del token: 32 bytes = 256 bits (el AC-7 pide ≥ 128). */
export const INVITE_TOKEN_BYTES = 32;
/** 32 bytes en base64url sin padding = 43 caracteres. Cualquier otra forma no es un token nuestro. */
export const INVITE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/**
 * Tope de plantel del equipo. Hoy el modelo `Team` NO tiene tope, así que es
 * `null`: `slotsLeft` y `maxMembers` salen en `null`, el enlace solo vence por
 * tiempo y `TEAM_FULL` no se emite. Cuando el producto defina un tope, basta
 * con resolverlo acá (o pasarlo al servicio): el chequeo de cupos bajo lock ya
 * está implementado y probado con concurrencia.
 */
export const TEAM_MAX_MEMBERS: number | null = null;

export const INVITE_NOT_FOUND_CODE = 'INVITE_NOT_FOUND';
export const INVITE_EXPIRED_CODE = 'INVITE_EXPIRED';
export const INVITE_REVOKED_CODE = 'INVITE_REVOKED';
export const TEAM_FULL_CODE = 'TEAM_FULL';

export const INVITE_NOT_FOUND_MESSAGE = 'Esta invitación no existe';
export const INVITE_EXPIRED_MESSAGE = 'Esta invitación venció. Pídele al capitán un enlace nuevo.';
export const INVITE_REVOKED_MESSAGE = 'El capitán anuló esta invitación. Pídele un enlace nuevo.';
export const TEAM_FULL_MESSAGE = 'El equipo ya completó sus cupos';

/** Campo de `errors[]` donde viaja el código (el mismo `errors[].code` que usa el muro). */
export const INVITE_ERROR_FIELD = 'token';

function inviteError(status: number, code: string, message: string): ApiError {
  return new ApiError(status, message, [{ field: INVITE_ERROR_FIELD, code, message }]);
}

/** 404: token inexistente, con forma inválida o de un equipo archivado (indistinguibles a propósito). */
export function inviteNotFound(): ApiError {
  return inviteError(404, INVITE_NOT_FOUND_CODE, INVITE_NOT_FOUND_MESSAGE);
}

export function inviteExpired(): ApiError {
  return inviteError(410, INVITE_EXPIRED_CODE, INVITE_EXPIRED_MESSAGE);
}

export function inviteRevoked(): ApiError {
  return inviteError(410, INVITE_REVOKED_CODE, INVITE_REVOKED_MESSAGE);
}

export function teamFull(): ApiError {
  return inviteError(409, TEAM_FULL_CODE, TEAM_FULL_MESSAGE);
}

/** Token aleatorio no adivinable: CSPRNG del sistema, apto para URL. */
export function generateInviteToken(): string {
  return randomBytes(INVITE_TOKEN_BYTES).toString('base64url');
}

export function isInviteTokenShape(raw: unknown): raw is string {
  return typeof raw === 'string' && INVITE_TOKEN_PATTERN.test(raw);
}

export function inviteExpiresAt(createdAt: Date): Date {
  return new Date(createdAt.getTime() + INVITE_TTL_MS);
}

export interface InviteValidityRow {
  expiresAt: Date;
  revokedAt: Date | null;
}

/**
 * Lanza el 410 que corresponda si el enlace ya no sirve. Primero el
 * vencimiento (un enlace anulado Y vencido responde `INVITE_EXPIRED`); el
 * límite es inclusivo: en `expiresAt` exacto ya venció.
 */
export function assertInviteUsable(link: InviteValidityRow, now: Date): void {
  if (link.expiresAt.getTime() <= now.getTime()) {
    throw inviteExpired();
  }
  if (link.revokedAt !== null) {
    throw inviteRevoked();
  }
}

/** Cupos libres; `null` si el equipo no tiene tope. Nunca negativo. */
export function slotsLeft(maxMembers: number | null, memberCount: number): number | null {
  return maxMembers === null ? null : Math.max(0, maxMembers - memberCount);
}
