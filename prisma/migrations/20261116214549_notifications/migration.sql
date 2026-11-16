-- SCRUM-195 (épica SCRUM-192): notificaciones dentro de la app.
--
-- Aditiva: 1 tabla NUEVA (notifications), sus índices, FKs y CHECKs.
-- No modifica columnas ni filas de tablas existentes.
--
-- Índices parciales y CHECK (Prisma no los modela; el schema engine los ignora, sin drift):
--   notifications_cheer_group_key: a lo sumo UNA notificación POST_CHEER por
--     (destinatario, publicación): es la agrupada del contrato ("Camila y 6 más").
--   notifications_unread_idx: contador de sin leer por categoría.
--   notifications_category_check: category ∈ partidos | muro | equipo.
--   notifications_actor_count_check: actorCount ≥ 1 (nunca contadores en cero o negativos).
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee esta tabla):
--   DROP TABLE "notifications";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261116214549_notifications'
--
-- LOCK: las FKs nuevas toman SHARE ROW EXCLUSIVE sobre "users", "Team",
-- "matches", "posts" y "post_comments" (bloquea escrituras, no lecturas;
-- instantáneo porque la tabla nueva está vacía). Varias sentencias deben quedar
-- atómicas (tabla + índices + FKs + CHECKs), así que se usa la alternativa
-- BEGIN; SET LOCAL …; COMMIT; de docs/MIGRATIONS.md (SCRUM-121). Si falla por
-- lock (55P03), la salida de Prisma dirá "current transaction is aborted" y el
-- error real queda en el log de Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "notifications" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "actorId" TEXT,
    "actorCount" INTEGER NOT NULL DEFAULT 1,
    "teamId" TEXT,
    "matchId" TEXT,
    "postId" TEXT,
    "commentId" TEXT,
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "notifications_userId_createdAt_id_idx" ON "notifications"("userId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "notifications_postId_idx" ON "notifications"("postId");

-- CreateIndex
CREATE INDEX "notifications_commentId_idx" ON "notifications"("commentId");

-- Índices parciales (ver encabezado)
CREATE UNIQUE INDEX "notifications_cheer_group_key" ON "notifications"("userId", "postId") WHERE "type" = 'POST_CHEER';

CREATE INDEX "notifications_unread_idx" ON "notifications"("userId", "category") WHERE "readAt" IS NULL;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "matches"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_postId_fkey" FOREIGN KEY ("postId") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_commentId_fkey" FOREIGN KEY ("commentId") REFERENCES "post_comments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "notifications" ADD CONSTRAINT "notifications_category_check" CHECK ("category" IN ('partidos', 'muro', 'equipo'));

ALTER TABLE "notifications" ADD CONSTRAINT "notifications_actor_count_check" CHECK ("actorCount" >= 1);

COMMIT;
