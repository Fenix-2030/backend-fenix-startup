-- SCRUM-170 (épica SCRUM-169, Muro): publicaciones, comentarios y "¡Vamos!".
-- Las tablas de comentarios y cheers se crean ya para que SCRUM-171 no necesite
-- otra migración.
--
-- Aditiva: 3 tablas NUEVAS (posts, post_comments, post_cheers), sus índices y FKs.
-- No modifica columnas ni filas de tablas existentes.
--
-- CHECK (Prisma no los modela; el schema engine los ignora, sin drift):
--   posts_audience_check: exactamente uno de comunaId/teamId, coherente con
--     audienceType ('comuna' → comunaId, 'team' → teamId).
--   posts_body_not_blank / post_comments_body_not_blank: el texto no es vacío
--     ni solo espacios (la app ya lo valida; la base es la última barrera).
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (el código anterior no lee estas tablas):
--   DROP TABLE "post_cheers";
--   DROP TABLE "post_comments";
--   DROP TABLE "posts";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261112210000_muro_posts'
--
-- LOCK: las FKs nuevas toman SHARE ROW EXCLUSIVE sobre "users", "Team",
-- "comunas" y "matches" (bloquea escrituras, no lecturas; instantáneo porque
-- las tablas nuevas están vacías). Varias sentencias deben quedar atómicas
-- (tablas + FKs + CHECKs), así que se usa la alternativa BEGIN; SET LOCAL …;
-- COMMIT; de docs/MIGRATIONS.md (SCRUM-121). Si falla por lock (55P03), la
-- salida de Prisma dirá "current transaction is aborted" y el error real
-- queda en el log de Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "posts" (
    "id" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "body" VARCHAR(500) NOT NULL,
    "audienceType" TEXT NOT NULL,
    "comunaId" TEXT,
    "teamId" TEXT,
    "matchId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "posts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "post_comments" (
    "id" TEXT NOT NULL,
    "postId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "body" VARCHAR(300) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "post_comments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "post_cheers" (
    "postId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "post_cheers_pkey" PRIMARY KEY ("postId","userId")
);

-- CreateIndex
CREATE INDEX "posts_comunaId_createdAt_id_idx" ON "posts"("comunaId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "posts_teamId_createdAt_id_idx" ON "posts"("teamId", "createdAt" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "posts_authorId_idx" ON "posts"("authorId");

-- CreateIndex
CREATE INDEX "post_comments_postId_createdAt_id_idx" ON "post_comments"("postId", "createdAt", "id");

-- AddForeignKey
ALTER TABLE "posts" ADD CONSTRAINT "posts_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "posts" ADD CONSTRAINT "posts_comunaId_fkey" FOREIGN KEY ("comunaId") REFERENCES "comunas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "posts" ADD CONSTRAINT "posts_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "posts" ADD CONSTRAINT "posts_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "matches"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_postId_fkey" FOREIGN KEY ("postId") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_cheers" ADD CONSTRAINT "post_cheers_postId_fkey" FOREIGN KEY ("postId") REFERENCES "posts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "post_cheers" ADD CONSTRAINT "post_cheers_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CHECK de audiencia (contrato del Muro, v1 2026-11-12)
ALTER TABLE "posts" ADD CONSTRAINT "posts_audience_check" CHECK (
  ("audienceType" = 'comuna' AND "comunaId" IS NOT NULL AND "teamId" IS NULL)
  OR ("audienceType" = 'team' AND "teamId" IS NOT NULL AND "comunaId" IS NULL)
);

ALTER TABLE "posts" ADD CONSTRAINT "posts_body_not_blank" CHECK (char_length(btrim("body")) > 0);

ALTER TABLE "post_comments" ADD CONSTRAINT "post_comments_body_not_blank" CHECK (char_length(btrim("body")) > 0);

COMMIT;
