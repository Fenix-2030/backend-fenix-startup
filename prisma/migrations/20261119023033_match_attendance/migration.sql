-- SCRUM-228 (épica SCRUM-219, match-path): asistencia al partido.
-- El capitán marca quiénes llegaron a un partido ya jugado. Solo la ve su equipo.
--
-- Aditiva: 1 tabla NUEVA ("match_attendance"), su índice y 2 FKs.
-- No modifica columnas ni filas de tablas existentes.
-- Depende de 20261119012446_match_callups solo en el código (la lista de la
-- asistencia son los convocados); esta tabla no tiene FK hacia "match_callups".
--
-- Una fila = un jugador MARCADO: "attended" true (llegó) o false (faltó).
-- Sin fila = sin marcar. Al ser BOOLEAN NOT NULL no hace falta ningún CHECK.
--
-- FKs (las dos ON DELETE CASCADE), las mismas de "match_callups":
--   (matchId, teamId) → "match_teams": el equipo es uno de los dos del partido.
--   (teamId, userId)  → "TeamMember" (índice único "TeamMember_teamId_userId_key"): el
--     jugador es miembro actual; al quitarlo del equipo su asistencia se borra sola.
--   SIN FK a "Team" (lección de SCRUM-192): un INSERT con FK a "Team" toma FOR KEY SHARE
--   sobre el equipo y puede formar deadlock con archivar o editar el equipo.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee esta tabla):
--   DROP TABLE "match_attendance";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261119023033_match_attendance'
--   OJO: el DOWN borra las asistencias cargadas.
--
-- LOCK: las FKs nuevas toman SHARE ROW EXCLUSIVE sobre "match_teams" y "TeamMember"
-- (bloquea escrituras, no lecturas; instantáneo porque la tabla nueva está vacía).
-- Varias sentencias deben quedar atómicas (tabla + índice + FKs), así que se usa la
-- alternativa BEGIN; SET LOCAL …; COMMIT; de docs/MIGRATIONS.md (SCRUM-121). Si falla
-- por lock (55P03), la salida de Prisma dirá "current transaction is aborted" y el
-- error real queda en el log de Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "match_attendance" (
    "matchId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "attended" BOOLEAN NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "match_attendance_pkey" PRIMARY KEY ("matchId","teamId","userId")
);

-- CreateIndex
CREATE INDEX "match_attendance_teamId_userId_idx" ON "match_attendance"("teamId", "userId");

-- AddForeignKey
ALTER TABLE "match_attendance" ADD CONSTRAINT "match_attendance_matchId_teamId_fkey" FOREIGN KEY ("matchId", "teamId") REFERENCES "match_teams"("matchId", "teamId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_attendance" ADD CONSTRAINT "match_attendance_teamId_userId_fkey" FOREIGN KEY ("teamId", "userId") REFERENCES "TeamMember"("teamId", "userId") ON DELETE CASCADE ON UPDATE CASCADE;

COMMIT;
