-- SCRUM-233 (épica SCRUM-213, Lanzar desafío): mensaje opcional del capitán que
-- propone al capitán rival ("¿Revancha del 3-3?").
--
-- Aditiva: 1 columna NUEVA y nullable en "matches" (sin default, sin backfill,
-- sin reescritura de la tabla). Los partidos existentes quedan en NULL (= sin
-- mensaje) y el código anterior no la lee ni la escribe.
--   "message" TEXT: 1 a 280 caracteres, una sola línea (la app la normaliza).
--
-- CHECK (Prisma no lo modela; el schema engine lo ignora, sin drift):
--   matches_message_check: NULL, o texto que no está en blanco ni pasa de 280
--     caracteres. El IS NULL es explícito: un CHECK que evalúa a NULL se da por
--     cumplido, pero así la regla se lee sola.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee esta columna):
--   ALTER TABLE "matches" DROP CONSTRAINT "matches_message_check", DROP COLUMN "message";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261120033000_match_message'
--   OJO: el DOWN borra los mensajes enviados.
--
-- LOCK: ADD COLUMN y ADD CONSTRAINT … CHECK toman ACCESS EXCLUSIVE sobre
-- "matches". ADD COLUMN nullable sin default es instantáneo; el CHECK recorre la
-- tabla una vez (todas las filas cumplen: la columna nueva es NULL). Van en UNA
-- sola sentencia ALTER TABLE, así que es atómica sin BEGIN/COMMIT.
-- lock_timeout de 5 s para no quedar en cola detrás de una transacción larga
-- (patrón de docs/MIGRATIONS.md, SCRUM-121).
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "matches" ADD COLUMN "message" TEXT,
ADD CONSTRAINT "matches_message_check" CHECK (
  "message" IS NULL
  OR (char_length("message") <= 280 AND char_length(btrim("message")) >= 1)
);

RESET lock_timeout;
