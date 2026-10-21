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
