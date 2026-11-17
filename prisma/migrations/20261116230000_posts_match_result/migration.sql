-- SCRUM-199 (épica SCRUM-192, Muro con resultado): una publicación puede llevar
-- adjunto un partido cerrado como jugado, y en ese caso el texto es opcional.
--
-- Aditiva: la columna "posts"."matchId" (nullable, FK a "matches" ON DELETE SET
-- NULL) ya existe desde 20261112210000_muro_posts. Esta migración:
--   1. Reemplaza el CHECK posts_body_not_blank por posts_body_not_blank_unless_match:
--      el texto no es vacío ni solo espacios, SALVO que la publicación tenga
--      partido adjunto. Es más permisivo: toda fila que cumplía el anterior
--      cumple el nuevo (la validación no puede fallar con datos existentes).
--   2. Índice "posts_matchId_idx" (FK sin índice: el SET NULL al borrar un
--      partido y las búsquedas por partido recorrían "posts" entero).
-- No modifica filas ni columnas.
--
-- OJO (consecuencia del CHECK): una publicación SIN texto y CON partido impide el
-- borrado FÍSICO de ese partido (el SET NULL dejaría una fila que viola el CHECK
-- → 23514). La app nunca borra partidos (se cancelan en soft y un partido
-- cerrado no se cancela); un borrado manual debe borrar antes esas publicaciones.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (en este orden; el código anterior exige texto no vacío, así que primero
--   hay que dar texto a las publicaciones de resultado sin texto):
--   UPDATE "posts" SET "body" = 'Resultado' WHERE char_length(btrim("body")) = 0;
--   DROP INDEX "posts_matchId_idx";
--   ALTER TABLE "posts" DROP CONSTRAINT "posts_body_not_blank_unless_match";
--   ALTER TABLE "posts" ADD CONSTRAINT "posts_body_not_blank" CHECK (char_length(btrim("body")) > 0);
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261116230000_posts_match_result'
--
-- LOCK: DROP/ADD CONSTRAINT toman ACCESS EXCLUSIVE sobre "posts" y el ADD CHECK
-- la recorre una vez; CREATE INDEX toma SHARE (bloquea escrituras, no lecturas).
-- La tabla es chica (Muro reciente). Quitar un CHECK y poner otro debe ser
-- atómico (nunca una ventana sin barrera), así que se usa la alternativa
-- BEGIN; SET LOCAL …; COMMIT; de docs/MIGRATIONS.md (SCRUM-121). Si falla por
-- lock (55P03), la salida de Prisma dirá "current transaction is aborted" y el
-- error real queda en el log de Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "posts" DROP CONSTRAINT "posts_body_not_blank";

ALTER TABLE "posts" ADD CONSTRAINT "posts_body_not_blank_unless_match" CHECK (
  char_length(btrim("body")) > 0 OR "matchId" IS NOT NULL
);

-- CreateIndex
CREATE INDEX "posts_matchId_idx" ON "posts"("matchId");

COMMIT;
