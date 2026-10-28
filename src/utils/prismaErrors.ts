import { ApiError } from './httpError';

/**
 * Mapeo COMPARTIDO de errores de Prisma a ApiError (SCRUM-43). Lo usa el
 * errorHandler de `src/app.ts`, así que cualquier servicio puede dejar
 * propagar estos errores sin envolverlos.
 *
 * - `P2028` (interactive transaction: no se pudo abrir dentro de `maxWait` o
 *   superó `timeout`) → 503: es contención/sobrecarga transitoria, no un bug;
 *   el cliente puede reintentar.
 * - Lock timeout de Postgres (`55P03`, ver `TX_LOCK_TIMEOUT_MS`) → 503 por el
 *   mismo motivo. Llega en dos formas (verificado contra PG17):
 *   `$queryRaw` → KnownRequestError `P2010` con `meta.code === '55P03'`;
 *   consultas del ORM → UnknownRequestError cuyo message incluye
 *   `code: "55P03"`.
 */
export const SERVICE_BUSY_MESSAGE = 'Servicio ocupado, intenta de nuevo en unos segundos';

/** Código de Prisma para "Transaction API error" (timeout / maxWait / tx cerrada). */
export const PRISMA_TRANSACTION_ERROR_CODE = 'P2028';

/** SQLSTATE de Postgres "lock_not_available" (lock_timeout excedido). */
export const PG_LOCK_NOT_AVAILABLE = '55P03';

function isLockTimeout(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const { code, meta, message } = err as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  if (code === 'P2010' && meta?.code === PG_LOCK_NOT_AVAILABLE) {
    return true;
  }
  return (
    (err as { name?: unknown }).name === 'PrismaClientUnknownRequestError' &&
    typeof message === 'string' &&
    message.includes(`code: "${PG_LOCK_NOT_AVAILABLE}"`)
  );
}

function prismaErrorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

/** Devuelve el ApiError equivalente o `null` si el error no tiene mapeo. */
export function mapPrismaError(err: unknown): ApiError | null {
  if (prismaErrorCode(err) === PRISMA_TRANSACTION_ERROR_CODE || isLockTimeout(err)) {
    return new ApiError(503, SERVICE_BUSY_MESSAGE);
  }
  return null;
}
