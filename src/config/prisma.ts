import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';

/**
 * Singleton de PrismaClient compartido por toda la app (un cliente por
 * proceso para no agotar el pool de conexiones de Postgres).
 * SCRUM-62 (Prisma 7): la conexión ya no sale del datasource de
 * `prisma/schema.prisma`; se pasa explícita con el driver adapter de `pg`.
 * DATABASE_URL la valida fail-fast `loadEnv()` antes de arrancar.
 */
export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});
