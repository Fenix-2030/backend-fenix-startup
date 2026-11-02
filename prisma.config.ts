import 'dotenv/config';
import { defineConfig } from 'prisma/config';

/**
 * SCRUM-62 · Configuración de la CLI de Prisma 7 (generate, migrate).
 * Prisma 7 ya no lee la URL desde `schema.prisma` ni carga `.env` por su cuenta:
 * la URL de Migrate sale de acá y `dotenv/config` mantiene el `.env` local.
 * Sin DATABASE_URL (por ejemplo el `postinstall` de un `npm ci`) igual se puede
 * generar el cliente; migrate sí la exige y falla con un mensaje claro.
 */
const url = process.env.DATABASE_URL;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  ...(url ? { datasource: { url } } : {}),
});
