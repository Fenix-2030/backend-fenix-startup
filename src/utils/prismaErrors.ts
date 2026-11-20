import { SERVICE_BUSY_RETRY_AFTER_S } from '../config/transactions';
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
 *   `code: "55P03"`. SCRUM-99: con Prisma 7 + adapter-pg llega como
 *   KnownRequestError `P2039` con
 *   `meta.driverAdapterError.cause.originalCode === '55P03'`, y en
 *   `$queryRaw`/`$executeRaw` como `P2010` con ese mismo SQLSTATE y sin
 *   `meta.code` (formas fijadas contra Postgres real en
 *   tests/integration/lockTimeout.int.test.ts).
 * - SCRUM-109: pool de `pg` agotado (`connectionTimeoutMillis` de
 *   `PG_POOL_OPTIONS` vencido) → 503 por el mismo motivo. Forma medida contra
 *   PG17 con Prisma 7.10.1 + pg-pool 3.14.0: un `Error` plano de pg-pool, SIN
 *   `code` ni `meta`, con message exacto `timeout exceeded when trying to
 *   connect` (igual en `$queryRaw`, consultas del ORM y al abrir `$transaction`;
 *   Prisma no lo envuelve). Al no traer código, se reconoce por igualdad EXACTA
 *   del message (no `includes`) y ausencia de `code`; la forma está fijada en
 *   tests/integration/poolTimeout.int.test.ts para que un upgrade la rompa.
 * - SCRUM-18: violación de la exclusion constraint `matches_venue_no_overlap`
 *   (`23P01`, dos partidos confirmados solapados en la misma cancha) → 409
 *   con `VENUE_SLOT_TAKEN_MESSAGE`. Hoy solo `accept` puede provocarla; se
 *   mapea acá para que NINGUNA ruta la convierta en un 500.
 * - SCRUM-176: texto con un byte que Postgres no acepta en UTF8 (`22021`,
 *   p. ej. U+0000 llegado en cualquier string del body, query o params) → 400
 *   con el envelope de validación. Forma medida contra PG17 con Prisma 7.10.1
 *   + adapter-pg: `P2039` (ORM, también dentro de `$transaction`) y `P2010`
 *   (`$queryRaw`) con el SQLSTATE en `meta.driverAdapterError.cause.originalCode`.
 *   Se mapea acá y no con un reviver de `express.json` (rechazado en G4: costo
 *   de CPU por valor del JSON antes de auth y rate limit); el camino normal no
 *   paga nada.
 */
export const SERVICE_BUSY_MESSAGE = 'Servicio ocupado, intenta de nuevo en unos segundos';

/** Código de Prisma para "Transaction API error" (timeout / maxWait / tx cerrada). */
export const PRISMA_TRANSACTION_ERROR_CODE = 'P2028';

/** SQLSTATE de Postgres "lock_not_available" (lock_timeout excedido). */
export const PG_LOCK_NOT_AVAILABLE = '55P03';

/** Código de Prisma 7 para un error del driver adapter (el SQLSTATE viaja en `meta`). */
export const PRISMA_DRIVER_ADAPTER_ERROR_CODE = 'P2039';

/** Código de Prisma para "Raw query failed" (`$queryRaw` / `$executeRaw`). */
export const PRISMA_RAW_QUERY_ERROR_CODE = 'P2010';

/** SQLSTATE de Postgres "character_not_in_repertoire" (p. ej. NUL en `text`). */
export const PG_CHARACTER_NOT_IN_REPERTOIRE = '22021';

/** SCRUM-176: mensaje fijo del 400 por texto con caracteres no permitidos (nunca el del driver). */
export const INVALID_TEXT_MESSAGE = 'El texto contiene caracteres no permitidos';

/** SQLSTATE original de un error de Prisma 7 + adapter-pg, o `undefined`. */
function driverAdapterSqlState(err: object): unknown {
  const meta = (err as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
  return meta?.driverAdapterError?.cause?.originalCode;
}

/** SCRUM-176: ¿Postgres rechazó un texto por carácter inválido (22021) vía Prisma 7? */
function isInvalidTextEncoding(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  return (
    (code === PRISMA_DRIVER_ADAPTER_ERROR_CODE || code === PRISMA_RAW_QUERY_ERROR_CODE) &&
    driverAdapterSqlState(err) === PG_CHARACTER_NOT_IN_REPERTOIRE
  );
}

function isLockTimeout(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const { code, meta, message } = err as { code?: unknown; meta?: { code?: unknown }; message?: unknown };
  if (code === PRISMA_RAW_QUERY_ERROR_CODE && meta?.code === PG_LOCK_NOT_AVAILABLE) {
    return true;
  }
  // SCRUM-99: formas Prisma 7 (adapter-pg): P2039 (ORM) y P2010 (raw). Match por SQLSTATE, nunca por texto.
  if (
    (code === PRISMA_DRIVER_ADAPTER_ERROR_CODE || code === PRISMA_RAW_QUERY_ERROR_CODE) &&
    driverAdapterSqlState(err) === PG_LOCK_NOT_AVAILABLE
  ) {
    return true;
  }
  return (
    (err as { name?: unknown }).name === 'PrismaClientUnknownRequestError' &&
    typeof message === 'string' &&
    message.includes(`code: "${PG_LOCK_NOT_AVAILABLE}"`)
  );
}

/** Message exacto con el que pg-pool rechaza al vencer `connectionTimeoutMillis` (SCRUM-109). */
export const PG_POOL_CONNECT_TIMEOUT_MESSAGE = 'timeout exceeded when trying to connect';

function isPoolConnectTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message === PG_POOL_CONNECT_TIMEOUT_MESSAGE &&
    (err as { code?: unknown }).code === undefined
  );
}

function prismaErrorCode(err: unknown): unknown {
  return typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
}

/** SCRUM-18: 409 de `accept` cuando la cancha ya está tomada en ese horario (contrato de la tarjeta). */
export const VENUE_SLOT_TAKEN_MESSAGE = 'Ese horario ya lo tomó otro partido en esta cancha';

/** Devuelve el ApiError equivalente o `null` si el error no tiene mapeo. */
export function mapPrismaError(err: unknown): ApiError | null {
  if (isVenueOverlapError(err)) {
    return new ApiError(409, VENUE_SLOT_TAKEN_MESSAGE);
  }
  if (prismaErrorCode(err) === PRISMA_TRANSACTION_ERROR_CODE || isLockTimeout(err) || isPoolConnectTimeout(err)) {
    return new ApiError(503, SERVICE_BUSY_MESSAGE, undefined, { retryAfterSeconds: SERVICE_BUSY_RETRY_AFTER_S });
  }
  if (isInvalidTextEncoding(err)) {
    return new ApiError(400, INVALID_TEXT_MESSAGE);
  }
  return null;
}

/** Nombre de la exclusion constraint de reservas (migración 20261103230000_matches_venue_no_overlap). */
export const VENUE_OVERLAP_CONSTRAINT = 'matches_venue_no_overlap';

/** SQLSTATE de Postgres "exclusion_violation". */
export const PG_EXCLUSION_VIOLATION = '23P01';

/**
 * SCRUM-18 / SCRUM-106: ¿el error es la violación de `matches_venue_no_overlap`?
 * Exige las DOS cosas, medidas contra Postgres 17 con Prisma 7.10.1 + adapter-pg
 * (tests/integration/reservasExclusion.int.test.ts, AC-07 y SCRUM-106):
 * - SQLSTATE `23P01` en `meta.driverAdapterError.cause.originalCode` (llega así
 *   en `P2039` del ORM y en `P2010` de `$queryRaw`/`$executeRaw`), y
 * - el nombre de la constraint, entre comillas dobles, en
 *   `meta.driverAdapterError.cause.originalMessage` (el driver no trae un campo
 *   `constraint`; el nombre viaja solo en el texto de Postgres, y las comillas
 *   evitan aceptar otra constraint cuyo nombre empiece igual). Solo se mira el
 *   nombre, no la frase de Postgres, que cambia con `lc_messages`.
 * Otra exclusion constraint (23P01 con otro nombre) ya NO da el 409 de reservas.
 * La forma de Prisma 6 (solo el nombre en `message`, sin SQLSTATE) deja de
 * aceptarse: develop corre Prisma 7 con versión fijada (SCRUM-62/109).
 * Si un upgrade de Prisma cambia la forma, el test de integración se rompe
 * en vez de dejar pasar un 500.
 */
export function isVenueOverlapError(err: unknown): boolean {
  if (!(err instanceof Error) || driverAdapterSqlState(err) !== PG_EXCLUSION_VIOLATION) {
    return false;
  }
  const originalMessage = (err as { meta?: { driverAdapterError?: { cause?: { originalMessage?: unknown } } } }).meta
    ?.driverAdapterError?.cause?.originalMessage;
  return typeof originalMessage === 'string' && originalMessage.includes(`"${VENUE_OVERLAP_CONSTRAINT}"`);
}
