import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  statusOf,
  type IntWorld,
} from './helpers/db';

/**
 * AC-20 (SCRUM-39): la migración add_match_team_side está aplicada (columna
 * nullable + índice) y los partidos legados (side NULL) se comportan según el
 * contrato. El ciclo up → down → up sobre datos de SCRUM-17 se verificó con
 * psql (ver encabezado del migration.sql y el reporte del PR).
 */
describeIntegration('Migración add_match_team_side y partidos legados (SCRUM-39, AC-20, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  it('la migración está registrada y aplicada', async () => {
    const rows = await prisma.$queryRaw<{ migration_name: string; finished_at: Date | null }[]>`
      SELECT migration_name, finished_at FROM "_prisma_migrations"
      WHERE migration_name LIKE '%_add_match_team_side'`;
    expect(rows).toHaveLength(1);
    expect(rows[0].finished_at).not.toBeNull();
  });

  it('match_teams.side es TEXT nullable sin default y existe el índice (teamId, side)', async () => {
    const columns = await prisma.$queryRaw<{ data_type: string; is_nullable: string; column_default: string | null }[]>`
      SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'match_teams' AND column_name = 'side'`;
    expect(columns).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);

    const indexes = await prisma.$queryRaw<{ indexdef: string }[]>`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'match_teams' AND indexname = 'match_teams_teamId_side_idx'`;
    expect(indexes).toHaveLength(1);
    expect(indexes[0].indexdef).toContain('("teamId", side)');
  });

  it('legado: sale en all, NO en received; accept → 409; el owner puede cancelarlo', async () => {
    const legacyId = await insertMatch(world, { legacy: true });

    const all = await request(app).get('/api/matches?scope=all').set('Authorization', bearerFor(world.rivalCaptain));
    const received = await request(app)
      .get('/api/matches?scope=received')
      .set('Authorization', bearerFor(world.rivalCaptain));
    expect(all.body.data.matches.map((m: { id: string }) => m.id)).toContain(legacyId);
    expect(all.body.data.matches.find((m: { id: string }) => m.id === legacyId).teams.map((t: { side: unknown }) => t.side)).toEqual([null, null]);
    expect(received.body.data.matches.map((m: { id: string }) => m.id)).not.toContain(legacyId);

    const accept = await request(app)
      .post(`/api/matches/${legacyId}/accept`)
      .set('Authorization', bearerFor(world.rivalCaptain));
    expect(accept.status).toBe(409);
    expect(await statusOf(legacyId)).toBe('propuesto');

    const cancel = await request(app).delete(`/api/matches/${legacyId}`).set('Authorization', bearerFor(world.proposer));
    expect(cancel.status).toBe(204);
    expect(await statusOf(legacyId)).toBe('cancelado');
  });

  it('PK compuesta: el mismo equipo no entra dos veces al mismo partido (P2002)', async () => {
    const matchId = await insertMatch(world);
    await expect(
      prisma.matchTeam.create({ data: { matchId, teamId: world.rivalTeamId, side: 'proponente' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });
});

/**
 * SCRUM-42: ciclo DOWN → UP automatizado de add_match_team_side con el SQL
 * REAL del migration.sql (UP = cuerpo; DOWN = sentencias documentadas en el
 * encabezado). Corre dentro de UNA transacción sobre fenix_test (el DDL de
 * Postgres es transaccional) que se revierte SIEMPRE al final: fenix_test
 * queda con las migraciones aplicadas pase lo que pase.
 */
describeIntegration('Migración add_match_team_side: ciclo DOWN → UP (SCRUM-42, Postgres real)', () => {
  const ROLLBACK = new Error('rollback intencional del ciclo down/up');
  let world: IntWorld;

  beforeAll(async () => {
    await resetDatabase(); // incluye el guard de fenix_test
    world = await seedWorld();
    await insertMatch(world);
    await insertMatch(world, { status: 'confirmado' });
    await insertMatch(world, { legacy: true });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function migrationSql(): { up: string[]; down: string[] } {
    const dir = join(__dirname, '..', '..', 'prisma', 'migrations');
    const name = readdirSync(dir).find((d) => d.endsWith('_add_match_team_side'));
    if (!name) throw new Error('migración add_match_team_side no encontrada');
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
      .map((line) => /^--\s+((?:DROP INDEX|ALTER TABLE) .+);\s*$/.exec(line)?.[1])
      .filter((stmt): stmt is string => stmt !== undefined);
    return { up, down };
  }

  type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

  async function snapshot(tx: Tx): Promise<{ matches: number; links: number; hasSide: boolean; hasIndex: boolean }> {
    const [counts] = await tx.$queryRaw<{ matches: bigint; links: bigint }[]>`
      SELECT (SELECT count(*) FROM "matches") AS matches, (SELECT count(*) FROM "match_teams") AS links`;
    const cols = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM information_schema.columns WHERE table_name = 'match_teams' AND column_name = 'side'`;
    const idx = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_indexes WHERE tablename = 'match_teams' AND indexname = 'match_teams_teamId_side_idx'`;
    return {
      matches: Number(counts.matches),
      links: Number(counts.links),
      hasSide: Number(cols[0].n) === 1,
      hasIndex: Number(idx[0].n) === 1,
    };
  }

  it('DOWN quita side e índice sin perder filas; UP los restaura; todo se revierte al final', async () => {
    const { up, down } = migrationSql();
    expect(down).toEqual([
      'DROP INDEX "match_teams_teamId_side_idx"',
      'ALTER TABLE "match_teams" DROP COLUMN "side"',
    ]);
    expect(up).toHaveLength(2);
    const sidesBefore = await prisma.matchTeam.findMany({ orderBy: [{ matchId: 'asc' }, { teamId: 'asc' }] });

    await expect(
      prisma.$transaction(
        async (tx) => {
          const [{ db }] = await tx.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
          expect(db).toBe('fenix_test');
          const before = await snapshot(tx);
          expect(before).toEqual({ matches: 3, links: 6, hasSide: true, hasIndex: true });

          for (const stmt of down) await tx.$executeRawUnsafe(stmt);
          expect(await snapshot(tx)).toEqual({ matches: 3, links: 6, hasSide: false, hasIndex: false });

          for (const stmt of up) await tx.$executeRawUnsafe(stmt);
          expect(await snapshot(tx)).toEqual({ matches: 3, links: 6, hasSide: true, hasIndex: true });
          const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM "match_teams" WHERE "side" IS NOT NULL`;
          expect(Number(n)).toBe(0); // el DOWN pierde los lados (columna nullable, sin backfill)

          throw ROLLBACK;
        },
        { timeout: 30_000 },
      ),
    ).rejects.toBe(ROLLBACK);

    // Revertido: esquema migrado y lados originales intactos.
    const after = await prisma.matchTeam.findMany({ orderBy: [{ matchId: 'asc' }, { teamId: 'asc' }] });
    expect(after).toEqual(sidesBefore);
    expect(after.filter((l) => l.side !== null)).toHaveLength(4);
    const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_indexes WHERE tablename = 'match_teams' AND indexname = 'match_teams_teamId_side_idx'`;
    expect(Number(n)).toBe(1);
  });
});
