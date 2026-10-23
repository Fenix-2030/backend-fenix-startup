-- SCRUM-47 (SCRUM-41 · C): comuna del catálogo en las canchas (decisión 5 del
-- founder, 2026-10-22).
--
-- Aditiva y reversible: agrega UNA columna NULLABLE sin default, su índice y la
-- FK a "comunas". NO hay backfill: las canchas existentes quedan con
-- "comunaId" = NULL hasta que su dueño las edite (el POST la exige y el PATCH
-- no permite quitarla; eso se valida en la app).
--   UP:   este archivo.
--   DOWN (en este orden):
--   ALTER TABLE "venues" DROP CONSTRAINT "venues_comunaId_fkey";
--   DROP INDEX "venues_comunaId_idx";
--   ALTER TABLE "venues" DROP COLUMN "comunaId";
--   y luego des-registrar la migración para que `migrate deploy` la vuelva a
--   aplicar: npx prisma migrate resolve --rolled-back 20261023120000_venue_comuna
--   OJO (verificado en PG17 con Prisma 6.19): `resolve --rolled-back` solo
--   acepta migraciones en estado FALLIDO (si se aplicó bien responde P3012).
--   Para revertir una aplicada con éxito, en lugar del resolve:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261023120000_venue_comuna'
-- El DOWN pierde las comunas asignadas a las canchas (no hay otra copia).
--
-- LOCK: ADD COLUMN nullable sin default es solo catálogo (instantáneo, sin
-- reescribir la tabla) pero toma ACCESS EXCLUSIVE breve sobre "venues". El
-- CREATE INDEX (no CONCURRENTLY: Prisma corre cada migración en una
-- transacción) bloquea escrituras en "venues" mientras indexa; con la columna
-- recién creada en NULL es inmediato. La FK valida filas existentes (todas
-- NULL → trivial) con SHARE ROW EXCLUSIVE sobre "venues" y "comunas".

-- AlterTable
ALTER TABLE "venues" ADD COLUMN     "comunaId" TEXT;

-- CreateIndex
CREATE INDEX "venues_comunaId_idx" ON "venues"("comunaId");

-- AddForeignKey
ALTER TABLE "venues" ADD CONSTRAINT "venues_comunaId_fkey" FOREIGN KEY ("comunaId") REFERENCES "comunas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
