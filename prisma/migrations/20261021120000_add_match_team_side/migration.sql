-- SCRUM-39: lado persistido de cada equipo en un partido (match-path).
-- Aditiva y reversible. Columna NULLABLE y SIN backfill: los partidos legados
-- (SCRUM-17) quedan con side NULL → no salen en la bandeja `received`,
-- accept/reject responden 409 y el owner puede cancelarlos.
-- Valores (validados en app, sin enum de Prisma): 'proponente' | 'rival'.
--
-- DOWN (manual, en este orden):
--   DROP INDEX "match_teams_teamId_side_idx";
--   ALTER TABLE "match_teams" DROP COLUMN "side";
--   DELETE FROM "_prisma_migrations" WHERE migration_name = '20261021120000_add_match_team_side';

-- AlterTable
ALTER TABLE "match_teams" ADD COLUMN "side" TEXT;

-- CreateIndex
CREATE INDEX "match_teams_teamId_side_idx" ON "match_teams"("teamId", "side");
