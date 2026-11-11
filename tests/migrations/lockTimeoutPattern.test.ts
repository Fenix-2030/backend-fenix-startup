import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LOCK_TIMEOUT_CUTOFF,
  MIGRATIONS_DOC,
  lockTimeoutViolations,
  migrationsViolatingPattern,
  readMigrations,
} from '../helpers/migrationLockTimeout';

/**
 * SCRUM-121: bajo `prisma migrate deploy` (Prisma 7.10.1) un `SET LOCAL
 * lock_timeout` suelto no rige. Toda migración posterior al corte debe usar el
 * patrón documentado en docs/MIGRATIONS.md; las 4 anteriores quedan como están
 * (cambiarlas cambia su checksum en `_prisma_migrations`).
 */
describe('patrón de lock_timeout en migraciones (SCRUM-121)', () => {
  describe('lockTimeoutViolations', () => {
    it('SET LOCAL lock_timeout suelto → violación que apunta al doc del patrón', () => {
      const violations = lockTimeoutViolations(`SET LOCAL lock_timeout = '5s';\nALTER TABLE "matches" ADD COLUMN "x" INTEGER;`);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain('SET LOCAL lock_timeout');
      expect(violations[0]).toContain(MIGRATIONS_DOC);
    });

    it('patrón documentado: SET lock_timeout de sesión + RESET al final → sin violaciones', () => {
      expect(
        lockTimeoutViolations(`SET lock_timeout = '5s';\nALTER TABLE "matches" ADD COLUMN "x" INTEGER;\nRESET lock_timeout;`),
      ).toEqual([]);
    });

    it('SET lock_timeout de sesión sin RESET → violación (el valor se filtra a las migraciones siguientes)', () => {
      const violations = lockTimeoutViolations(`SET lock_timeout = '5s';\nALTER TABLE "matches" ADD COLUMN "x" INTEGER;`);
      expect(violations).toHaveLength(1);
      expect(violations[0]).toContain('RESET lock_timeout');
      expect(violations[0]).toContain(MIGRATIONS_DOC);
    });

    it('BEGIN; SET LOCAL …; COMMIT; → sin violaciones (alternativa permitida)', () => {
      expect(
        lockTimeoutViolations(
          `BEGIN;\nSET LOCAL lock_timeout = '5s';\nALTER TABLE "matches" ADD COLUMN "x" INTEGER;\nCOMMIT;`,
        ),
      ).toEqual([]);
    });

    it('SET LOCAL después del COMMIT vuelve a ser violación', () => {
      expect(lockTimeoutViolations(`BEGIN;\nCOMMIT;\nSET LOCAL lock_timeout = '5s';`)).toHaveLength(1);
    });

    it('un BEGIN dentro de un bloque DO $$ … $$ no cuenta como transacción', () => {
      const sql = `SET LOCAL lock_timeout = '5s';\nDO $$\nBEGIN\n  PERFORM 1;\nEND $$;\nALTER TABLE "matches" ADD COLUMN "x" INTEGER;`;
      expect(lockTimeoutViolations(sql)).toHaveLength(1);
    });

    it('comentarios y textos que mencionan SET LOCAL lock_timeout no cuentan; mayúsculas/minúsculas da igual', () => {
      const sql = `-- antes se usaba SET LOCAL lock_timeout = '5s';\n/* SET LOCAL lock_timeout */\nSELECT 'SET LOCAL lock_timeout = 1';\nset   LOCK_TIMEOUT = '5s';\nreset lock_timeout;`;
      expect(lockTimeoutViolations(sql)).toEqual([]);
    });

    it('sin lock_timeout → sin violaciones', () => {
      expect(lockTimeoutViolations(`CREATE INDEX "x_idx" ON "matches"("startAt");`)).toEqual([]);
    });
  });

  describe('migraciones reales de prisma/migrations', () => {
    const migrations = readMigrations();

    it('el corte existe en prisma/migrations', () => {
      expect(migrations.map((m) => m.name)).toContain(LOCK_TIMEOUT_CUTOFF);
    });

    it('ninguna migración posterior al corte viola el patrón de docs/MIGRATIONS.md', () => {
      const offenders = migrationsViolatingPattern(migrations);
      const report = offenders.map((o) => `${o.name}: ${o.violations.join(' | ')}`).join('\n');
      expect(report).toBe('');
    });

    it('las únicas migraciones con SET LOCAL suelto son las 4 anteriores al corte (exentas por checksum)', () => {
      const legacy = migrations.filter((m) => lockTimeoutViolations(m.sql).length > 0).map((m) => m.name);
      expect(legacy).toEqual([
        '20261023120000_venue_comuna',
        '20261103123423_matches_venue_start_idx',
        '20261103230000_matches_venue_no_overlap',
        '20261104200000_match_cancellation',
      ]);
      expect(legacy.every((name) => name <= LOCK_TIMEOUT_CUTOFF)).toBe(true);
    });

    it('una migración nueva con SET LOCAL suelto haría fallar el chequeo', () => {
      const withNew = [
        ...migrations,
        { name: '20991231000000_nueva', sql: `SET LOCAL lock_timeout = '5s';\nALTER TABLE "matches" ADD COLUMN "x" INTEGER;` },
      ];
      const offenders = migrationsViolatingPattern(withNew);
      expect(offenders.map((o) => o.name)).toEqual(['20991231000000_nueva']);
      expect(offenders[0].violations[0]).toContain(MIGRATIONS_DOC);
    });
  });

  it('el doc del patrón existe y trae el ejemplo copiable', () => {
    const doc = join(__dirname, '..', '..', MIGRATIONS_DOC);
    expect(existsSync(doc)).toBe(true);
    const text = readFileSync(doc, 'utf8');
    expect(text).toContain("SET lock_timeout = '5s';");
    expect(text).toContain('RESET lock_timeout;');
    expect(text).toContain(LOCK_TIMEOUT_CUTOFF);
  });
});
