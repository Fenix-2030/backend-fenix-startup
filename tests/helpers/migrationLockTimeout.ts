import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * SCRUM-121: análisis estático del patrón de `lock_timeout` en las migraciones.
 *
 * Prisma 7.10.1 (`prisma migrate deploy`) parte el migration.sql en sentencias
 * y manda cada una por separado en modo autocommit: un `SET LOCAL lock_timeout`
 * suelto no tiene efecto (Postgres avisa "SET LOCAL can only be used in
 * transaction blocks"). El patrón vigente está en docs/MIGRATIONS.md.
 */
export const MIGRATIONS_DOC = 'docs/MIGRATIONS.md';

/**
 * Última migración anterior al patrón. Las 4 que usan `SET LOCAL lock_timeout`
 * suelto (venue_comuna, matches_venue_start_idx, matches_venue_no_overlap y
 * match_cancellation) ya están aplicadas en prod y no se reescriben: cambiar el
 * archivo cambia el checksum que Prisma guarda en `_prisma_migrations`.
 */
export const LOCK_TIMEOUT_CUTOFF = '20261104200000_match_cancellation';

export const MIGRATIONS_DIR = join(__dirname, '..', '..', 'prisma', 'migrations');

/**
 * Quita comentarios (`--` y `/* *\/`), literales entre comillas simples y
 * cuerpos con dollar-quoting (`$$ … $$`, `$tag$ … $tag$`) para que un `BEGIN`
 * dentro de un bloque `DO` o de un texto no cuente como sentencia.
 */
export function stripSql(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (rest.startsWith('/*')) {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
      continue;
    }
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") {
          j += 2;
          continue;
        }
        if (sql[j] === "'") break;
        j += 1;
      }
      out += "''";
      i = j + 1;
      continue;
    }
    const tag = /^\$[A-Za-z_]*\$/.exec(rest);
    if (tag) {
      const end = sql.indexOf(tag[0], i + tag[0].length);
      i = end === -1 ? sql.length : end + tag[0].length;
      out += '$$';
      continue;
    }
    out += sql[i];
    i += 1;
  }
  return out;
}

/** Sentencias de nivel superior, normalizadas (espacios colapsados, mayúsculas). */
export function topLevelStatements(sql: string): string[] {
  return stripSql(sql)
    .split(';')
    .map((stmt) => stmt.replace(/\s+/g, ' ').trim().toUpperCase())
    .filter((stmt) => stmt.length > 0);
}

/**
 * Devuelve las violaciones del patrón de `lock_timeout` en un migration.sql:
 * - `SET LOCAL lock_timeout` fuera de un `BEGIN … COMMIT` explícito: no rige.
 * - `SET lock_timeout` de sesión sin un `RESET lock_timeout` posterior: el
 *   valor se filtra a las migraciones siguientes del mismo `migrate deploy`
 *   (Prisma usa una sola conexión para todas).
 */
export function lockTimeoutViolations(sql: string): string[] {
  const violations: string[] = [];
  let inTransaction = false;
  let sessionTimeoutOpen = false;
  for (const stmt of topLevelStatements(sql)) {
    if (/^(BEGIN|START TRANSACTION)\b/.test(stmt)) {
      inTransaction = true;
    } else if (/^(COMMIT|END|ROLLBACK)\b/.test(stmt)) {
      inTransaction = false;
    } else if (/^SET LOCAL LOCK_TIMEOUT\b/.test(stmt)) {
      if (!inTransaction) {
        violations.push(
          `"SET LOCAL lock_timeout" fuera de BEGIN … COMMIT: bajo prisma migrate deploy no tiene efecto. ` +
            `Usa el patrón de ${MIGRATIONS_DOC} ("SET lock_timeout" + "RESET lock_timeout").`,
        );
      }
    } else if (/^SET (SESSION )?LOCK_TIMEOUT\b/.test(stmt)) {
      sessionTimeoutOpen = true;
    } else if (/^RESET (LOCK_TIMEOUT|ALL)\b/.test(stmt)) {
      sessionTimeoutOpen = false;
    }
  }
  if (sessionTimeoutOpen) {
    violations.push(
      `"SET lock_timeout" sin "RESET lock_timeout" al final: el valor se filtra a las migraciones siguientes. ` +
        `Ver ${MIGRATIONS_DOC}.`,
    );
  }
  return violations;
}

export interface MigrationFile {
  name: string;
  sql: string;
}

export function readMigrations(dir: string = MIGRATIONS_DIR): MigrationFile[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name, 'migration.sql'), 'utf8') }));
}

/** Migraciones nuevas (posteriores al corte) que no cumplen el patrón. */
export function migrationsViolatingPattern(migrations: MigrationFile[]): Array<{ name: string; violations: string[] }> {
  return migrations
    .filter((m) => m.name > LOCK_TIMEOUT_CUTOFF)
    .map((m) => ({ name: m.name, violations: lockTimeoutViolations(m.sql) }))
    .filter((m) => m.violations.length > 0);
}
