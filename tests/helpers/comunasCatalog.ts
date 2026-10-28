import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Catálogo de comunas tal como lo carga la migración (SCRUM-45). Se PARSEA
 * del migration.sql real para que el mock de Prisma y los tests usen
 * exactamente las mismas 52 filas que `migrate deploy` (una sola fuente).
 */
export const COMUNAS_MIGRATION = '20261023090000_add_comunas';

export interface CatalogComuna {
  id: string;
  nombre: string;
}

export function comunasMigrationSql(): string {
  return readFileSync(
    join(__dirname, '..', '..', 'prisma', 'migrations', COMUNAS_MIGRATION, 'migration.sql'),
    'utf8',
  );
}

let cache: CatalogComuna[] | null = null;

/** Filas `('slug', 'Nombre')` del INSERT del seed, en el orden del archivo. */
export function comunasCatalog(): CatalogComuna[] {
  if (!cache) {
    const sql = comunasMigrationSql();
    const insert = sql.slice(sql.indexOf('INSERT INTO "comunas"'));
    cache = [...insert.matchAll(/\('([^']+)', '([^']+)'\)/g)].map((m) => ({ id: m[1], nombre: m[2] }));
  }
  return cache.map((comuna) => ({ ...comuna }));
}
