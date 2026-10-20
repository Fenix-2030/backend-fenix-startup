import { PrismaClient } from '@prisma/client';

/**
 * Singleton de PrismaClient compartido por toda la app (un cliente por
 * proceso para no agotar el pool de conexiones de Postgres).
 * La URL de conexión sale de DATABASE_URL (env del datasource en
 * `prisma/schema.prisma`), validada fail-fast por `loadEnv()`.
 */
export const prisma = new PrismaClient();
