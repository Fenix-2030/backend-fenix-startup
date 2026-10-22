/**
 * Opciones EXPLÍCITAS de las interactive transactions (SCRUM-43).
 * - `maxWait`: cuánto se espera para obtener una conexión del pool y abrir la
 *   transacción.
 * - `timeout`: duración máxima de la transacción abierta (incluye esperas de
 *   locks de fila).
 * Si se exceden, Prisma lanza `P2028`, que el errorHandler mapea a 503
 * (`src/utils/prismaErrors.ts`).
 */
export const TX_MAX_WAIT_MS = 5000;
export const TX_TIMEOUT_MS = 10000;

export const TX_OPTIONS = { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS } as const;
