-- SCRUM-24 (Reservas A): índice compuesto (venueId, startAt) en "matches" para
-- los dos patrones de consulta nuevos:
--   1. aviso de horario ocupado al proponer (POST /api/matches):
--      venueId = $1 AND status = 'confirmado' AND startAt < $fin AND endAt > $inicio
--   2. ocupación de una cancha (GET /api/venues/:venueId/occupancy): el mismo
--      filtro sobre una ventana de ≤ 14 días, ORDER BY startAt, id.
--
-- Aditiva y reversible: solo crea un índice; no toca columnas ni datos. Se
-- mantiene "matches_venueId_idx" (lo usa la FK y no se quita en esta tarjeta).
--   UP:   este archivo.
--   DOWN: DROP INDEX "matches_venueId_startAt_idx";
--         y luego des-registrar la migración para que `migrate deploy` la
--         vuelva a aplicar:
--         DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261103123423_matches_venue_start_idx';
--
-- LOCK: Prisma corre la migración en UNA transacción, así que no se puede usar
-- CREATE INDEX CONCURRENTLY; el CREATE INDEX toma SHARE sobre "matches"
-- (bloquea escrituras, no lecturas) mientras construye el índice. Con el
-- volumen actual dura milisegundos. El riesgo es quedar en cola detrás de una
-- transacción larga sobre "matches": lock_timeout de 5 s (si no obtiene el
-- lock, la migración falla limpia y se reintenta el deploy). Mismo patrón que
-- 20261023120000_venue_comuna.
SET LOCAL lock_timeout = '5s';

-- CreateIndex
CREATE INDEX "matches_venueId_startAt_idx" ON "matches"("venueId", "startAt");
