import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

/**
 * SCRUM-109: opciones explícitas del pool de `pg` que usa el adapter.
 * Con Prisma 7 los parámetros `connection_limit` / `pool_timeout` de la URL ya
 * no se aplican, y los defaults de pg-pool (3.14) esperan una conexión libre
 * SIN límite (`connectionTimeoutMillis: 0`): con el pool agotado la request
 * quedaba colgada hasta el timeout del router de Heroku (30 s).
 * - `max: 10` por proceso (cada dyno tiene su pool; revisar al escalar contra
 *   el `max_connections` de RDS).
 * - `connectionTimeoutMillis: 5000`: si no hay conexión libre en 5 s, pg-pool
 *   rechaza y `mapPrismaError` responde 503 `SERVICE_BUSY_MESSAGE` (reintentable).
 * - `idleTimeoutMillis: 10000`: cierra conexiones ociosas (igual que el default).
 * Constantes, sin variable de entorno (decisión de Triage: sin precondición de deploy).
 */
export const PG_POOL_OPTIONS = Object.freeze({
  max: 10,
  connectionTimeoutMillis: 5000,
  idleTimeoutMillis: 10000,
});

/** Config del adapter `pg` para una URL dada (la usan el singleton y los tests de integración). */
export function pgAdapterConfig(connectionString: string | undefined): {
  connectionString: string | undefined;
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
} {
  return { connectionString, ...PG_POOL_OPTIONS };
}

/**
 * Singleton de PrismaClient compartido por toda la app (un cliente por
 * proceso para no agotar el pool de conexiones de Postgres).
 * SCRUM-62 (Prisma 7): la conexión ya no sale del datasource de
 * `prisma/schema.prisma`; se pasa explícita con el driver adapter de `pg`.
 * DATABASE_URL la valida fail-fast `loadEnv()` antes de arrancar.
 */
export const prisma = new PrismaClient({
  adapter: new PrismaPg(pgAdapterConfig(process.env.DATABASE_URL)),
});
