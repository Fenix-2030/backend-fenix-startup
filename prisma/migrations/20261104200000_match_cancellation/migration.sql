-- SCRUM-19 (Reservas C, match-path): registro de la cancelación de un partido.
-- Ambos capitanes (owner o capitán actual del rival) cancelan un confirmado
-- hasta la hora de inicio; queda quién canceló, cuándo y si fue tardía
-- (confirmado cancelado con menos de 24 h para el inicio).
--
-- Aditiva: 3 columnas nuevas en "matches".
--   cancelledAt      TIMESTAMP(3) NULL
--   cancelledById    TEXT NULL, FK a users (RESTRICT/CASCADE, patrón de ownerId)
--   lateCancellation BOOLEAN NOT NULL DEFAULT false (el default evita backfill;
--                    en PG11+ ADD COLUMN con default constante no reescribe la tabla)
-- Las filas existentes quedan con NULL/false: los cancelados legados (por el
-- owner antes de este cambio o por archivar equipo) se serializan con
-- `cancellation = null`. Sin índice nuevo: no hay consultas por estas columnas.
-- No toca la exclusion constraint "matches_venue_no_overlap" (SCRUM-18): un
-- partido cancelado deja de ocupar la cancha porque la constraint aplica solo a
-- status = 'confirmado'.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (en este orden; el código anterior no lee estas columnas):
--   ALTER TABLE "matches" DROP CONSTRAINT "matches_cancelledById_fkey";
--   ALTER TABLE "matches" DROP COLUMN "lateCancellation", DROP COLUMN "cancelledById", DROP COLUMN "cancelledAt";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261104200000_match_cancellation'
--
-- LOCK: ADD COLUMN toma ACCESS EXCLUSIVE sobre "matches" (instantáneo, sin
-- reescritura) y ADD CONSTRAINT ... FOREIGN KEY valida las filas (todas NULL).
-- lock_timeout de 5 s para no quedar en cola detrás de una transacción larga
-- (mismo patrón que 20261103230000_matches_venue_no_overlap).
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "matches" ADD COLUMN     "cancelledAt" TIMESTAMP(3),
ADD COLUMN     "cancelledById" TEXT,
ADD COLUMN     "lateCancellation" BOOLEAN NOT NULL DEFAULT false;

-- AddForeignKey
ALTER TABLE "matches" ADD CONSTRAINT "matches_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
