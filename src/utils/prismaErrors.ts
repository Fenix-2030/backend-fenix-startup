import { ApiError } from './httpError';

/**
 * Mapeo COMPARTIDO de errores de Prisma a ApiError (SCRUM-43). Lo usa el
 * errorHandler de `src/app.ts`, así que cualquier servicio puede dejar
 * propagar estos errores sin envolverlos.
 *
 * - `P2028` (interactive transaction: no se pudo abrir dentro de `maxWait` o
 *   superó `timeout`) → 503: es contención/sobrecarga transitoria, no un bug;
 *   el cliente puede reintentar.
 */
export const SERVICE_BUSY_MESSAGE = 'Servicio ocupado, reintentá en unos segundos';

/** Código de Prisma para "Transaction API error" (timeout / maxWait / tx cerrada). */
export const PRISMA_TRANSACTION_ERROR_CODE = 'P2028';

function prismaErrorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

/** Devuelve el ApiError equivalente o `null` si el error no tiene mapeo. */
export function mapPrismaError(err: unknown): ApiError | null {
  if (prismaErrorCode(err) === PRISMA_TRANSACTION_ERROR_CODE) {
    return new ApiError(503, SERVICE_BUSY_MESSAGE);
  }
  return null;
}
