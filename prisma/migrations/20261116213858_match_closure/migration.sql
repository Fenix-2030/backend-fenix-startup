-- SCRUM-197 (épica SCRUM-192, match-path): cierre del partido con doble
-- confirmación. Cada capitán carga SU reporte; cuando los dos coinciden el
-- partido se cierra como "jugado" (con marcador) o "no_jugado".
--
-- Aditiva:
--   1. 4 columnas NUEVAS y nullable en "matches" (sin default, sin backfill, sin
--      reescritura de la tabla): closureStatus, resultHome, resultAway, closedAt.
--      `status` NO cambia: un partido cerrado sigue "confirmado", así los
--      clientes actuales siguen leyendo el mismo enum de estados.
--   2. Tabla NUEVA "match_result_reports": un reporte por partido y por equipo
--      (PK compuesta) con FK compuesta a "match_teams" (el equipo que reporta es
--      uno de los dos del partido) y FK a "users" (quién lo cargó, SET NULL).
--
-- home / resultHome = goles del equipo con side 'proponente' (local);
-- away / resultAway = goles del equipo con side 'rival' (visita).
--
-- CHECK (Prisma no los modela; el schema engine los ignora, sin drift):
--   matches_closure_check: o las 4 columnas son NULL (sin cerrar), o el partido
--     está 'confirmado', tiene closedAt y es 'jugado' con ambos marcadores entre
--     0 y 99, o 'no_jugado' sin marcador. Consecuencia: la BASE impide cancelar
--     (status = 'cancelado') un partido cerrado, por cualquier camino.
--   match_result_reports_shape_check: notPlayed sin marcador, o marcador
--     completo entre 0 y 99.
--   Los IS NOT NULL son explícitos: un CHECK que evalúa a NULL se da por cumplido.
--
-- Índices: el historial cara a cara usa los existentes (match_teams_teamId_idx,
-- la PK de match_teams y la PK de matches); no se agrega ninguno a "matches".
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (en este orden; el código anterior no lee estas columnas ni la tabla):
--   DROP TABLE "match_result_reports";
--   ALTER TABLE "matches" DROP CONSTRAINT "matches_closure_check";
--   ALTER TABLE "matches" DROP COLUMN "closedAt", DROP COLUMN "resultAway", DROP COLUMN "resultHome", DROP COLUMN "closureStatus";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261116213858_match_closure'
--   OJO: el DOWN borra los resultados y reportes cargados.
--
-- LOCK: ADD COLUMN y ADD CONSTRAINT … CHECK toman ACCESS EXCLUSIVE sobre
-- "matches". ADD COLUMN nullable sin default es instantáneo; el CHECK recorre la
-- tabla una vez (todas las filas cumplen: las columnas nuevas son NULL). Las FKs
-- de la tabla nueva toman SHARE ROW EXCLUSIVE sobre "match_teams" y "users"
-- (instantáneo: la tabla nueva está vacía). Varias sentencias deben quedar
-- atómicas, así que se usa la alternativa BEGIN; SET LOCAL …; COMMIT; de
-- docs/MIGRATIONS.md (SCRUM-121). Si falla por lock (55P03), la salida de Prisma
-- dirá "current transaction is aborted" y el error real queda en el log de
-- Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "matches" ADD COLUMN     "closedAt" TIMESTAMP(3),
ADD COLUMN     "closureStatus" TEXT,
ADD COLUMN     "resultAway" INTEGER,
ADD COLUMN     "resultHome" INTEGER;

-- CHECK de coherencia del cierre
ALTER TABLE "matches" ADD CONSTRAINT "matches_closure_check" CHECK (
  ("closureStatus" IS NULL AND "resultHome" IS NULL AND "resultAway" IS NULL AND "closedAt" IS NULL)
  OR (
    "closureStatus" IS NOT NULL AND "closedAt" IS NOT NULL AND "status" = 'confirmado'
    AND (
      ("closureStatus" = 'jugado'
        AND "resultHome" IS NOT NULL AND "resultAway" IS NOT NULL
        AND "resultHome" BETWEEN 0 AND 99 AND "resultAway" BETWEEN 0 AND 99)
      OR ("closureStatus" = 'no_jugado' AND "resultHome" IS NULL AND "resultAway" IS NULL)
    )
  )
);

-- CreateTable
CREATE TABLE "match_result_reports" (
    "matchId" TEXT NOT NULL,
    "teamId" TEXT NOT NULL,
    "reportedById" TEXT,
    "notPlayed" BOOLEAN NOT NULL DEFAULT false,
    "home" INTEGER,
    "away" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "match_result_reports_pkey" PRIMARY KEY ("matchId","teamId")
);

-- CreateIndex
CREATE INDEX "match_result_reports_reportedById_idx" ON "match_result_reports"("reportedById");

-- AddForeignKey
ALTER TABLE "match_result_reports" ADD CONSTRAINT "match_result_reports_matchId_teamId_fkey" FOREIGN KEY ("matchId", "teamId") REFERENCES "match_teams"("matchId", "teamId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_result_reports" ADD CONSTRAINT "match_result_reports_reportedById_fkey" FOREIGN KEY ("reportedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- CHECK de forma del reporte
ALTER TABLE "match_result_reports" ADD CONSTRAINT "match_result_reports_shape_check" CHECK (
  ("notPlayed" AND "home" IS NULL AND "away" IS NULL)
  OR (NOT "notPlayed"
    AND "home" IS NOT NULL AND "away" IS NOT NULL
    AND "home" BETWEEN 0 AND 99 AND "away" BETWEEN 0 AND 99)
);

COMMIT;
