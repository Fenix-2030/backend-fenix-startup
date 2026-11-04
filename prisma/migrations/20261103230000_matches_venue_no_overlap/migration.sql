-- SCRUM-18 (Reservas B, match-path): sin doble reserva GARANTIZADO POR LA BASE.
-- Dos partidos CONFIRMADOS de la misma cancha no pueden solaparse en el
-- tiempo. Exclusion constraint GiST sobre (venueId =, tsrange(startAt, endAt) &&)
-- con WHERE status = 'confirmado': propuesto, rechazado y cancelado no ocupan
-- horario. Rango '[)': bloques contiguos (19:00-20:00 y 20:00-21:00) no chocan.
-- startAt/endAt son timestamp(3) SIN zona (Prisma DateTime), por eso tsrange
-- (tstzrange exigiría un cast a timestamptz, que no es IMMUTABLE y no se
-- admite en una expresión de índice).
--
-- Prisma no modela EXCLUDE: vive solo en este SQL (comentario en schema.prisma).
-- `prisma migrate diff` no la ve como drift (verificado en el PR).
--
-- Aditiva y reversible: no toca columnas ni datos.
--   UP:   este archivo.
--   DOWN (en este orden):
--   ALTER TABLE "matches" DROP CONSTRAINT "matches_venue_no_overlap";
--   (la extensión btree_gist queda instalada: es inocua y otra cosa podría usarla)
--   y luego des-registrar la migración para que `migrate deploy` la vuelva a
--   aplicar (resolve --rolled-back solo acepta migraciones FALLIDAS, P3012):
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261103230000_matches_venue_no_overlap'
--
-- PRECONDICIÓN DE DEPLOY: el usuario de la app debe poder ejecutar
-- CREATE EXTENSION btree_gist (extensión "trusted" desde PG13: basta el
-- privilegio CREATE sobre la base, p. ej. ser su dueño). Si no lo tiene, el
-- usuario maestro la crea UNA vez antes del release; entonces el IF NOT EXISTS
-- de abajo no hace nada.
-- PRE-CHEQUEO: si ya hay confirmados solapados en la misma cancha (el MVP no
-- los impedía) la migración aborta con un mensaje claro y Heroku no despliega
-- (fase release). Correr antes, en solo lectura, la consulta del bloque DO.
--
-- LOCK: Prisma corre la migración en UNA transacción; ADD CONSTRAINT ... EXCLUDE
-- toma ACCESS EXCLUSIVE sobre "matches" mientras construye el índice GiST
-- (milisegundos con el volumen actual). lock_timeout de 5 s para no quedar en
-- cola detrás de una transacción larga bloqueando todo lo demás (si no obtiene
-- el lock, la migración falla limpia y se reintenta el deploy). Mismo patrón
-- que 20261023120000_venue_comuna.
SET LOCAL lock_timeout = '5s';

-- CreateExtension
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Pre-chequeo: aborta con mensaje claro si ya existen confirmados solapados
-- (o un confirmado con endAt < startAt, que tsrange no puede representar).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "matches" WHERE "status" = 'confirmado' AND "endAt" < "startAt"
  ) THEN
    RAISE EXCEPTION 'Hay partidos confirmados con endAt anterior a startAt: corregirlos antes de migrar';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "matches" a
    JOIN "matches" b ON a."venueId" = b."venueId" AND a."id" < b."id"
    WHERE a."status" = 'confirmado' AND b."status" = 'confirmado'
      AND a."startAt" < b."endAt" AND a."endAt" > b."startAt"
  ) THEN
    RAISE EXCEPTION 'Hay partidos confirmados solapados: resolverlos antes de migrar';
  END IF;
END $$;

-- AddExclusionConstraint
ALTER TABLE "matches" ADD CONSTRAINT "matches_venue_no_overlap"
  EXCLUDE USING gist ("venueId" WITH =, tsrange("startAt", "endAt", '[)') WITH &&)
  WHERE ("status" = 'confirmado');
