-- SCRUM-193 (épica SCRUM-192): invitación al equipo por enlace.
--
-- Aditiva: 1 tabla NUEVA ("team_invite_links") con sus índices y FK, y 1 columna
-- NUEVA nullable sin default en "TeamMember" ("inviteLinkId", con FK SET NULL e índice).
-- No modifica ni reescribe filas existentes (ADD COLUMN nullable sin default es
-- solo de catálogo). El código anterior ignora la tabla y la columna.
--
-- Índice único PARCIAL (Prisma no lo modela; el schema engine lo ignora, sin
-- drift, igual que "team_members_one_captain_per_team"):
--   team_invite_links_one_active_per_team: a lo sumo UN enlace sin anular
--   ("revokedAt" IS NULL) por equipo. La app anula el anterior antes de crear
--   otro, bajo FOR UPDATE del equipo; la base es la última barrera.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee nada de esto):
--   ALTER TABLE "TeamMember" DROP COLUMN "inviteLinkId";   -- arrastra su FK
--   DROP TABLE "team_invite_links";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261116214244_team_invite_links'
--
-- LOCK: ADD COLUMN toma ACCESS EXCLUSIVE sobre "TeamMember" (instantáneo: solo
-- catálogo). Las FKs toman SHARE ROW EXCLUSIVE sobre "TeamMember", "Team" y la
-- tabla nueva (bloquea escrituras, no lecturas); la de "TeamMember" valida las
-- filas existentes, todas con NULL (un recorrido de la tabla, chica hoy).
-- Varias sentencias deben quedar atómicas (columna + tabla + FKs + índices),
-- así que se usa la alternativa BEGIN; SET LOCAL …; COMMIT; de
-- docs/MIGRATIONS.md (SCRUM-121). Si falla por lock (55P03), la salida de
-- Prisma dirá "current transaction is aborted" y el error real queda en el log
-- de Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "TeamMember" ADD COLUMN     "inviteLinkId" TEXT;

-- CreateTable
CREATE TABLE "team_invite_links" (
    "id" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "createdById" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "team_invite_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "team_invite_links_token_key" ON "team_invite_links"("token");

-- CreateIndex
CREATE INDEX "team_invite_links_teamId_idx" ON "team_invite_links"("teamId");

-- CreateIndex (para el ON DELETE SET NULL de "TeamMember_inviteLinkId_fkey"; la columna recién
-- creada es toda NULL, así que construirlo es inmediato).
CREATE INDEX "TeamMember_inviteLinkId_idx" ON "TeamMember"("inviteLinkId");

-- CreateIndex (parcial, solo en SQL): un enlace sin anular por equipo.
CREATE UNIQUE INDEX "team_invite_links_one_active_per_team" ON "team_invite_links"("teamId") WHERE "revokedAt" IS NULL;

-- AddForeignKey
ALTER TABLE "TeamMember" ADD CONSTRAINT "TeamMember_inviteLinkId_fkey" FOREIGN KEY ("inviteLinkId") REFERENCES "team_invite_links"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_invite_links" ADD CONSTRAINT "team_invite_links_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
