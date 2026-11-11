/**
 * Opciones EXPLÍCITAS de las interactive transactions (SCRUM-43).
 * - `maxWait`: cuánto se espera para obtener una conexión del pool y abrir la
 *   transacción.
 * - `timeout`: duración máxima de la transacción abierta. OJO: Prisma marca
 *   la transacción como expirada pero NO cancela la sentencia en curso, así
 *   que por sí solo no acota una espera de lock (review SCRUM-43).
 * - `lock_timeout` (TX_LOCK_TIMEOUT_MS): cada interactive transaction lo fija
 *   con `SET LOCAL` al empezar (`setLockTimeout` en src/utils/dbLocks.ts);
 *   Postgres cancela la sentencia que espera un lock más que eso (55P03) y
 *   se liberan los locks ya tomados al hacer rollback.
 * `P2028` y el lock timeout se mapean a 503 (`src/utils/prismaErrors.ts`).
 */
export const TX_MAX_WAIT_MS = 5000;
export const TX_TIMEOUT_MS = 10000;
/** Espera máxima de UN lock de fila dentro de la transacción (< TX_TIMEOUT_MS). */
export const TX_LOCK_TIMEOUT_MS = 4000;

export const TX_OPTIONS = { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS } as const;

/**
 * SCRUM-152: segundos de la cabecera `Retry-After` de todo 503 SERVICE_BUSY
 * (P2028, lock timeout 55P03, timeout del pool; ver src/utils/prismaErrors.ts).
 * Fijo y chico: es contención transitoria, del orden de TX_LOCK_TIMEOUT_MS.
 */
export const SERVICE_BUSY_RETRY_AFTER_S = 3;
