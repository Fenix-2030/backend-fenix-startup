import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * SQL REAL de la migración venue_comuna (SCRUM-47) para los ciclos DOWN → UP:
 * UP = cuerpo sin comentarios; DOWN = sentencias documentadas en el
 * encabezado (`-- ALTER TABLE …;` / `-- DROP INDEX …;`). La usan
 * venuesComuna.int.test.ts y comunas.int.test.ts (el DOWN de add_comunas
 * exige revertir ANTES esta migración, que depende de "comunas" por FK).
 */
export function venueComunaMigration(): { name: string; up: string[]; down: string[] } {
  const dir = join(__dirname, '..', '..', '..', 'prisma', 'migrations');
  const name = readdirSync(dir).find((d) => d.endsWith('_venue_comuna'));
  if (!name) throw new Error('migración venue_comuna no encontrada');
  const sql = readFileSync(join(dir, name, 'migration.sql'), 'utf8');
  const up = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
  const down = sql
    .split('\n')
    .map((line) => /^--\s+((?:ALTER TABLE|DROP INDEX) .+);\s*$/.exec(line)?.[1])
    .filter((stmt): stmt is string => stmt !== undefined);
  return { name, up, down };
}
