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
-- LOCK (review SCRUM-47, medido con pg_locks): Prisma corre la migración en
-- UNA transacción, así que el ACCESS EXCLUSIVE del ADD COLUMN sobre "venues"
-- se mantiene hasta el COMMIT (bloquea lecturas y escrituras de "venues"
-- durante toda la migración). Con la columna nueva en NULL, el índice y la
-- validación de la FK son inmediatos, así que dura milisegundos. El riesgo es
-- quedar en cola detrás de una consulta larga sobre "venues" y bloquear todo
-- lo que llegue después: por eso lock_timeout de 5 s (si no obtiene el lock,
-- la migración falla limpia y se reintenta el deploy).
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "venues" ADD COLUMN     "comunaId" TEXT;

-- CreateIndex
CREATE INDEX "venues_comunaId_idx" ON "venues"("comunaId");

-- AddForeignKey
ALTER TABLE "venues" ADD CONSTRAINT "venues_comunaId_fkey" FOREIGN KEY ("comunaId") REFERENCES "comunas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
