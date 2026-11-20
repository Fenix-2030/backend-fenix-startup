-- SCRUM-203 (épica Pizarra táctica 3D): formación guardada por equipo.
--
-- Aditiva: 1 tabla NUEVA "team_formations" (sin backfill; ningún código
-- anterior la lee ni la escribe). Una fila por equipo como máximo (PK = teamId).
--   "format"  TEXT  'f5' | 'f7' | 'f11'
--   "base"    TEXT  formación base válida para el formato (3 por formato)
--   "slots"   JSONB lista, en el orden de la base, de { x, y, userId }; la app
--                   valida cada elemento (x, y de 0 a 100; userId miembro o null)
--   "updatedAt"
-- FK a "Team" con ON DELETE CASCADE. Los userId van dentro del JSON sin FK: quien
-- deja el equipo se lee como cupo libre (la lectura filtra por miembros actuales).
--
-- CHECKs (Prisma no los modela; el schema engine los ignora, sin drift):
--   team_formations_format_check: formato válido.
--   team_formations_base_check: base válida PARA ese formato.
--   team_formations_slots_check: lista JSON de 5 (F5) a 11 (F11) elementos.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee esta tabla):
--   DROP TABLE "team_formations";
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261120213000_team_formation'
--   OJO: el DOWN borra las formaciones guardadas.
--
-- LOCK: CREATE TABLE con FK pide SHARE ROW EXCLUSIVE sobre "Team" (un instante,
-- no recorre la tabla). lock_timeout de 5 s para no quedar en cola detrás de una
-- transacción larga (patrón de docs/MIGRATIONS.md, SCRUM-121). Una sola sentencia:
-- atómica sin BEGIN/COMMIT.
SET lock_timeout = '5s';

-- CreateTable
CREATE TABLE "team_formations" (
    "teamId" TEXT NOT NULL,
    "format" TEXT NOT NULL,
    "base" TEXT NOT NULL,
    "slots" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "team_formations_pkey" PRIMARY KEY ("teamId"),
    CONSTRAINT "team_formations_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "team_formations_format_check" CHECK ("format" IN ('f5', 'f7', 'f11')),
    CONSTRAINT "team_formations_base_check" CHECK (
      ("format" = 'f5' AND "base" IN ('1-2-1', '2-2', '2-1-1'))
      OR ("format" = 'f7' AND "base" IN ('2-3-1', '3-2-1', '3-1-2'))
      OR ("format" = 'f11' AND "base" IN ('4-4-2', '4-3-3', '3-5-2'))
    ),
    CONSTRAINT "team_formations_slots_check" CHECK (
      jsonb_typeof("slots") = 'array' AND jsonb_array_length("slots") BETWEEN 5 AND 11
    )
);

RESET lock_timeout;
