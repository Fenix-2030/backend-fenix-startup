-- SCRUM-226 (épica SCRUM-218, match-path): convocatoria del partido.
-- El capitán convoca titulares y banca; cada jugador responde "voy" o "no puedo".
--
-- Aditiva: 1 tabla NUEVA ("match_callups"), su índice, 2 FKs y 2 CHECKs.
-- No modifica columnas ni filas de tablas existentes.
--
-- FKs (las dos ON DELETE CASCADE):
--   (matchId, teamId) → "match_teams": el equipo convocante es uno de los dos del partido.
--   (teamId, userId)  → "TeamMember" (índice único "TeamMember_teamId_userId_key"): el
--     convocado es miembro actual; al quitarlo del equipo su convocatoria se borra sola.
--   SIN FK a "Team" (lección de SCRUM-192): un INSERT con FK a "Team" toma FOR KEY SHARE
--   sobre el equipo y puede formar deadlock con archivar o editar el equipo.
--
-- CHECK (Prisma no los modela; el schema engine los ignora, sin drift):
--   match_callups_role_check: role ∈ titular | banca.
--   match_callups_response_check: sin responder (response y respondedAt NULL) o
--     response ∈ voy | no_puedo con respondedAt. Los IS NOT NULL son explícitos: un
--     CHECK que evalúa a NULL se da por cumplido.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee esta tabla):
--   DROP TABLE "match_callups";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261119012446_match_callups'
--   OJO: el DOWN borra las convocatorias y respuestas cargadas.
--
-- LOCK: las FKs nuevas toman SHARE ROW EXCLUSIVE sobre "match_teams" y "TeamMember"
-- (bloquea escrituras, no lecturas; instantáneo porque la tabla nueva está vacía).
-- Varias sentencias deben quedar atómicas (tabla + índice + FKs + CHECKs), así que se
-- usa la alternativa BEGIN; SET LOCAL …; COMMIT; de docs/MIGRATIONS.md (SCRUM-121). Si
-- falla por lock (55P03), la salida de Prisma dirá "current transaction is aborted" y
-- el error real queda en el log de Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "match_callups" (
    "matchId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "response" TEXT,
    "respondedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "match_callups_pkey" PRIMARY KEY ("matchId","teamId","userId")
);

-- CreateIndex
CREATE INDEX "match_callups_teamId_userId_idx" ON "match_callups"("teamId", "userId");

-- AddForeignKey
ALTER TABLE "match_callups" ADD CONSTRAINT "match_callups_matchId_teamId_fkey" FOREIGN KEY ("matchId", "teamId") REFERENCES "match_teams"("matchId", "teamId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_callups" ADD CONSTRAINT "match_callups_teamId_userId_fkey" FOREIGN KEY ("teamId", "userId") REFERENCES "TeamMember"("teamId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- CHECK de tokens y coherencia de la respuesta
ALTER TABLE "match_callups" ADD CONSTRAINT "match_callups_role_check" CHECK ("role" IN ('titular', 'banca'));

ALTER TABLE "match_callups" ADD CONSTRAINT "match_callups_response_check" CHECK (
  ("response" IS NULL AND "respondedAt" IS NULL)
  OR ("response" IS NOT NULL AND "respondedAt" IS NOT NULL AND "response" IN ('voy', 'no_puedo'))
);

COMMIT;
