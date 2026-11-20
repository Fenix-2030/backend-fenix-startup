import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockTimeoutViolations } from '../helpers/migrationLockTimeout';
import { describeIntegration, prisma } from './helpers/db';
import { assertSafeTestDatabaseUrl } from './helpers/safety';

/**
 * SCRUM-121: el patrón de lock_timeout de docs/MIGRATIONS.md rige de verdad
 * bajo `prisma migrate deploy` (Prisma 7.10.1) en Postgres real.
 *
 * Aislamiento: corre `migrate deploy` con un juego de migraciones de prueba en
 * un SCHEMA propio de fenix_test (`?schema=scrum121_lock_probe`), con su propio
 * `_prisma_migrations`. No toca `public` ni las migraciones del repo, y borra
 * el schema al terminar.
 */
const SCHEMA = 'scrum121_lock_probe';
const REPO_ROOT = join(__dirname, '..', '..');
const PRISMA_BIN = join(REPO_ROOT, 'node_modules', '.bin', 'prisma');

const SETUP_SQL = 'CREATE TABLE "lt_target" ("id" INTEGER);\n';

/** AC-1: el patrón documentado, con sondas que guardan el lock_timeout vigente en cada punto. */
const PROBE_OK_SQL = `SET lock_timeout = '5s';
CREATE TABLE "lt_inside" AS SELECT current_setting('lock_timeout') AS v;
ALTER TABLE "lt_target" ADD COLUMN "probe" INTEGER;
RESET lock_timeout;
CREATE TABLE "lt_after" AS SELECT current_setting('lock_timeout') AS v;
`;

/** AC-2: el patrón documentado tal cual (la sentencia que toma el lock va primero). */
const PROBE_LOCKED_SQL = `SET lock_timeout = '5s';
ALTER TABLE "lt_target" ADD COLUMN "probe" INTEGER;
RESET lock_timeout;
`;

interface DeployResult {
  code: number;
  output: string;
  ms: number;
}

function probeUrl(): string {
  const base = process.env.DATABASE_URL ?? '';
  assertSafeTestDatabaseUrl(base);
  const url = new URL(base);
  url.searchParams.set('schema', SCHEMA);
  return url.toString();
}

function deploy(configPath: string): Promise<DeployResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    execFile(
      PRISMA_BIN,
      ['migrate', 'deploy', '--config', configPath],
      { cwd: REPO_ROOT, env: { ...process.env }, timeout: 45_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, output: `${stdout}\n${stderr}`, ms: Date.now() - started });
      },
    );
  });
}

/** Directorio temporal con prisma.config.ts + schema + migración de setup aplicada. */
async function preparedProject(): Promise<{ dir: string; config: string; addMigration: (name: string, sql: string) => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'scrum121-'));
  const migrations = join(dir, 'migrations');
  mkdirSync(migrations);
  writeFileSync(join(migrations, 'migration_lock.toml'), 'provider = "postgresql"\n');
  writeFileSync(join(dir, 'schema.prisma'), 'datasource db {\n  provider = "postgresql"\n}\n');
  const config = join(dir, 'prisma.config.ts');
  writeFileSync(
    config,
    `export default ${JSON.stringify({
      schema: join(dir, 'schema.prisma'),
      migrations: { path: migrations },
      datasource: { url: probeUrl() },
    })};\n`,
  );
  const addMigration = (name: string, sql: string): void => {
    mkdirSync(join(migrations, name));
    writeFileSync(join(migrations, name, 'migration.sql'), sql);
  };
  addMigration('00000000000001_setup', SETUP_SQL);
  const setup = await deploy(config);
  if (setup.code !== 0) throw new Error(`setup de ${SCHEMA} falló:\n${setup.output}`);
  return { dir, config, addMigration };
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Otra conexión abre una transacción que retiene ACCESS SHARE sobre lt_target hasta `release()`. */
async function holdAccessShare(): Promise<{ release: () => Promise<void> }> {
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  let unlock!: () => void;
  const released = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const holder = prisma.$transaction(
    async (tx: Tx) => {
      await tx.$executeRawUnsafe(`LOCK TABLE "${SCHEMA}"."lt_target" IN ACCESS SHARE MODE`);
      locked();
      await released;
    },
    { timeout: 40_000, maxWait: 5_000 },
  );
  await lockTaken;
  return {
    release: async () => {
      unlock();
      await holder;
    },
  };
}

async function dropSchema(): Promise<void> {
  const [{ db }] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  if (db !== 'fenix_test') throw new Error(`[integration] ABORTADO: conectado a "${db}", no a fenix_test`);
  await prisma.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${SCHEMA}" CASCADE`);
}

describeIntegration('Patrón de lock_timeout bajo prisma migrate deploy (SCRUM-121, Postgres real)', () => {
  const dirs: string[] = [];

  beforeEach(async () => {
    await dropSchema();
  });

  afterAll(async () => {
    await dropSchema();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    await prisma.$disconnect();
  });

  it('las migraciones de prueba cumplen el chequeo estático del patrón', () => {
    expect(lockTimeoutViolations(PROBE_OK_SQL)).toEqual([]);
    expect(lockTimeoutViolations(PROBE_LOCKED_SQL)).toEqual([]);
    const doc = readFileSync(join(REPO_ROOT, 'docs', 'MIGRATIONS.md'), 'utf8');
    expect(doc).toContain("SET lock_timeout = '5s';");
    expect(doc).toContain('RESET lock_timeout;');
  });

  it("AC-1: dentro de la migración lock_timeout vale '5s', se aplica completa y el RESET lo devuelve al valor por defecto", async () => {
    const project = await preparedProject();
    dirs.push(project.dir);
    project.addMigration('00000000000002_lock_timeout_probe', PROBE_OK_SQL);

    const result = await deploy(project.config);
    expect(result.code).toBe(0);

    const [inside] = await prisma.$queryRawUnsafe<{ v: string }[]>(`SELECT v FROM "${SCHEMA}"."lt_inside"`);
    expect(inside.v).toBe('5s');

    const [{ v: serverDefault }] = await prisma.$queryRaw<{ v: string }[]>`SELECT current_setting('lock_timeout') AS v`;
    const [after] = await prisma.$queryRawUnsafe<{ v: string }[]>(`SELECT v FROM "${SCHEMA}"."lt_after"`);
    expect(after.v).toBe(serverDefault);

    const rows = await prisma.$queryRawUnsafe<{ migration_name: string; finished: boolean; applied_steps_count: number }[]>(
      `SELECT migration_name, finished_at IS NOT NULL AS finished, applied_steps_count
         FROM "${SCHEMA}"."_prisma_migrations" ORDER BY migration_name`,
    );
    expect(rows.map((r) => [r.migration_name, r.finished])).toEqual([
      ['00000000000001_setup', true],
      ['00000000000002_lock_timeout_probe', true],
    ]);
    const cols = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.columns
      WHERE table_schema = ${SCHEMA} AND table_name = 'lt_target' AND column_name = 'probe'`;
    expect(Number(cols[0].n)).toBe(1);
  });

  it('AC-2: con ACCESS SHARE retenido por otra conexión, el ALTER falla con 55P03 a los ~5 s y la migración queda fallida sin cambios', async () => {
    const project = await preparedProject();
    dirs.push(project.dir);
    // Línea base: cuánto tarda la CLI sin nada que aplicar (arranque de Node + Prisma).
    const baseline = await deploy(project.config);
    expect(baseline.code).toBe(0);

    project.addMigration('00000000000002_lock_timeout_probe', PROBE_LOCKED_SQL);
    const lock = await holdAccessShare();
    let result: DeployResult;
    try {
      result = await deploy(project.config);
    } finally {
      await lock.release();
    }

    expect(result.code).not.toBe(0);
    expect(result.output).toContain('55P03');
    expect(result.output).toContain('lock timeout');
    // Esperó el lock_timeout (≈ 5 s) y no más: sin timeout esperaría hasta que el holder suelte (~40 s).
    const waited = result.ms - baseline.ms;
    expect(result.ms).toBeGreaterThanOrEqual(5_000);
    expect(waited).toBeLessThanOrEqual(6_000);

    const rows = await prisma.$queryRawUnsafe<{ finished: boolean; rolled_back: boolean; logs: string | null }[]>(
      `SELECT finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS rolled_back, logs
         FROM "${SCHEMA}"."_prisma_migrations" WHERE migration_name = '00000000000002_lock_timeout_probe'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].finished).toBe(false);
    expect(rows[0].rolled_back).toBe(false);
    expect(rows[0].logs).toContain('55P03');

    const cols = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.columns
      WHERE table_schema = ${SCHEMA} AND table_name = 'lt_target' AND column_name = 'probe'`;
    expect(Number(cols[0].n)).toBe(0);
  });
});
