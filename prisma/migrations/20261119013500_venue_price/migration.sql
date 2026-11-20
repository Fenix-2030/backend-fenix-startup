-- SCRUM-222 (épica SCRUM-216, gestión deportiva): precio de la cancha. El dueño
-- publica cuánto cuesta jugar (precio por hora en CLP), para qué formato de
-- fútbol y un detalle corto.
--
-- Aditiva: 3 columnas NUEVAS y nullable en "venues" (sin default, sin backfill,
-- sin reescritura de la tabla). Las canchas existentes quedan con las 3 en NULL
-- (= sin precio) y el código anterior no las lee ni las escribe.
--   "pricePerHour" INTEGER: CLP entero, 1 a 1.000.000.
--   "priceFormat"  TEXT:    'f5' | 'f7' | 'f11' (opcional).
--   "priceNote"    TEXT:    detalle de 1 a 80 caracteres (opcional).
--
-- CHECK de coherencia (Prisma no lo modela; el schema engine lo ignora, sin drift):
--   venues_price_check: o las 3 columnas son NULL (sin precio), o hay precio
--     entre 1 y 1.000.000 y, si vienen, el formato es un token válido y la nota
--     no está en blanco ni pasa de 80 caracteres. Consecuencia: la BASE impide un
--     formato o una nota sin precio, por cualquier camino.
--   Los IS NOT NULL son explícitos: un CHECK que evalúa a NULL se da por cumplido.
--   El servicio escribe siempre las 3 columnas juntas en UN solo UPDATE, así que
--   dos ediciones concurrentes no pueden dejar una mezcla que viole el CHECK.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee estas columnas):
--   ALTER TABLE "venues" DROP CONSTRAINT "venues_price_check", DROP COLUMN "priceNote", DROP COLUMN "priceFormat", DROP COLUMN "pricePerHour";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261119013500_venue_price'
--   OJO: el DOWN borra los precios cargados.
--
-- LOCK: ADD COLUMN y ADD CONSTRAINT … CHECK toman ACCESS EXCLUSIVE sobre
-- "venues". ADD COLUMN nullable sin default es instantáneo; el CHECK recorre la
-- tabla una vez (todas las filas cumplen: las columnas nuevas son NULL). Van en
-- UNA sola sentencia ALTER TABLE, así que es atómica sin BEGIN/COMMIT.
-- lock_timeout de 5 s para no quedar en cola detrás de una transacción larga
-- (patrón de docs/MIGRATIONS.md, SCRUM-121).
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "venues" ADD COLUMN "pricePerHour" INTEGER,
ADD COLUMN "priceFormat" TEXT,
ADD COLUMN "priceNote" TEXT,
ADD CONSTRAINT "venues_price_check" CHECK (
  ("pricePerHour" IS NULL AND "priceFormat" IS NULL AND "priceNote" IS NULL)
  OR (
    "pricePerHour" IS NOT NULL AND "pricePerHour" BETWEEN 1 AND 1000000
    AND ("priceFormat" IS NULL OR "priceFormat" IN ('f5', 'f7', 'f11'))
    AND ("priceNote" IS NULL OR (char_length("priceNote") <= 80 AND char_length(btrim("priceNote")) >= 1))
  )
);

RESET lock_timeout;
