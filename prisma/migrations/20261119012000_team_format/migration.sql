-- SCRUM-220 (épica SCRUM-215, gestión deportiva): formato del equipo de fútbol.
-- El capitán indica si su equipo juega fútbol 5, 7 u 11; define los cupos de la
-- pizarra (titulares), NO un tope de miembros.
--
-- Aditiva: UNA columna nueva y nullable en "Team" (sin default, sin backfill,
-- sin reescritura de la tabla). Los equipos existentes quedan en NULL y el
-- código anterior no la lee ni la escribe.
--
-- CHECK (Prisma no lo modela; el schema engine lo ignora, sin drift):
--   Team_format_check: "format" es NULL, o es 'f5' | 'f7' | 'f11' Y el deporte es
--     'futbol'. La BASE impide un formato en un equipo de otro deporte, por
--     cualquier camino. El servicio cumple la regla antes de escribir (al cambiar
--     el deporte a uno que no es fútbol deja "format" en NULL en el mismo UPDATE,
--     con la fila del equipo bloqueada).
--   ("sport" es NOT NULL, así que la condición nunca evalúa a NULL.)
--   OJO (rollback de código): la versión anterior de la app cambia "sport" sin
--   tocar "format". Si se vuelve a esa versión con equipos que ya tienen formato,
--   pasar uno de esos equipos a otro deporte falla con 23514 (500) hasta aplicar
--   el DOWN de abajo.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee la columna):
--   ALTER TABLE "Team" DROP CONSTRAINT "Team_format_check", DROP COLUMN "format";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261119012000_team_format'
--   OJO: el DOWN borra los formatos cargados.
--
-- LOCK: ADD COLUMN y ADD CONSTRAINT … CHECK toman ACCESS EXCLUSIVE sobre "Team".
-- ADD COLUMN nullable sin default es instantáneo; el CHECK recorre la tabla una
-- vez (todas las filas cumplen: la columna nueva es NULL). Van en UNA sola
-- sentencia ALTER TABLE, así que es atómica sin BEGIN/COMMIT. lock_timeout de 5 s
-- para no quedar en cola detrás de una transacción larga (patrón de
-- docs/MIGRATIONS.md, SCRUM-121).
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Team" ADD COLUMN "format" TEXT,
ADD CONSTRAINT "Team_format_check" CHECK (
  "format" IS NULL
  OR ("format" IN ('f5', 'f7', 'f11') AND "sport" = 'futbol')
);

RESET lock_timeout;
