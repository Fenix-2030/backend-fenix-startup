-- SCRUM-45 (SCRUM-41 · A): catálogo de comunas de la Región Metropolitana y
-- comunas del usuario y del equipo (decisiones del founder, 2026-10-22).
--
-- Aditiva y reversible: crea 3 tablas nuevas y NO toca tablas ni datos
-- existentes. Usuarios y equipos actuales quedan sin comunas (0 filas), que es
-- un estado válido: el FE se las pide cuando hace falta.
--   UP:   este archivo (DDL + seed de las 52 comunas).
--   DOWN (en este orden: primero las tablas que referencian a "comunas"):
--   DROP TABLE IF EXISTS "team_comunas";
--   DROP TABLE IF EXISTS "user_comunas";
--   DROP TABLE IF EXISTS "comunas";
--   y luego des-registrar la migración para que `migrate deploy` la vuelva a
--   aplicar: npx prisma migrate resolve --rolled-back 20261023090000_add_comunas
-- El DOWN pierde las comunas elegidas por usuarios y equipos (no hay otra copia).
--
-- SEED: el catálogo (52 comunas de la RM: 32 de la provincia de Santiago + 3
-- Cordillera + 3 Chacabuco + 4 Maipo + 5 Melipilla + 5 Talagante) se carga acá
-- mismo para que `prisma migrate deploy` lo deje listo en TODOS los entornos.
-- `id` = slug ascii estable (minúsculas, sin tildes, ñ → n, espacios → "-"):
-- es parte del wire-contract (`comunaIds`) y NO debe cambiar nunca. El INSERT
-- es idempotente (ON CONFLICT DO NOTHING): re-ejecutarlo no duplica filas.
--
-- Verificación post-deploy (debe devolver 52):
--   SELECT count(*) FROM "comunas" WHERE "region" = 'RM';
--
-- LOCK: solo crea objetos nuevos; los ADD CONSTRAINT … FOREIGN KEY toman un
-- lock SHARE ROW EXCLUSIVE breve sobre "users" y "Team" (tablas nuevas vacías:
-- validación instantánea).

-- CreateTable
CREATE TABLE "comunas" (
    "id" TEXT NOT NULL,
    "nombre" TEXT NOT NULL,
    "region" TEXT NOT NULL DEFAULT 'RM',

    CONSTRAINT "comunas_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "user_comunas" (
    "userId" TEXT NOT NULL,
    "comunaId" TEXT NOT NULL,

    CONSTRAINT "user_comunas_pkey" PRIMARY KEY ("userId","comunaId")
);

-- CreateTable
CREATE TABLE "team_comunas" (
    "teamId" TEXT NOT NULL,
    "comunaId" TEXT NOT NULL,

    CONSTRAINT "team_comunas_pkey" PRIMARY KEY ("teamId","comunaId")
);

-- CreateIndex
CREATE INDEX "user_comunas_comunaId_idx" ON "user_comunas"("comunaId");

-- CreateIndex
CREATE INDEX "team_comunas_comunaId_idx" ON "team_comunas"("comunaId");

-- AddForeignKey
ALTER TABLE "user_comunas" ADD CONSTRAINT "user_comunas_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_comunas" ADD CONSTRAINT "user_comunas_comunaId_fkey" FOREIGN KEY ("comunaId") REFERENCES "comunas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_comunas" ADD CONSTRAINT "team_comunas_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "team_comunas" ADD CONSTRAINT "team_comunas_comunaId_fkey" FOREIGN KEY ("comunaId") REFERENCES "comunas"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Seed: 52 comunas de la Región Metropolitana (idempotente)
INSERT INTO "comunas" ("id", "nombre") VALUES
  ('cerrillos', 'Cerrillos'),
  ('cerro-navia', 'Cerro Navia'),
  ('conchali', 'Conchalí'),
  ('el-bosque', 'El Bosque'),
  ('estacion-central', 'Estación Central'),
  ('huechuraba', 'Huechuraba'),
  ('independencia', 'Independencia'),
  ('la-cisterna', 'La Cisterna'),
  ('la-florida', 'La Florida'),
  ('la-granja', 'La Granja'),
  ('la-pintana', 'La Pintana'),
  ('la-reina', 'La Reina'),
  ('las-condes', 'Las Condes'),
  ('lo-barnechea', 'Lo Barnechea'),
  ('lo-espejo', 'Lo Espejo'),
  ('lo-prado', 'Lo Prado'),
  ('macul', 'Macul'),
  ('maipu', 'Maipú'),
  ('nunoa', 'Ñuñoa'),
  ('pedro-aguirre-cerda', 'Pedro Aguirre Cerda'),
  ('penalolen', 'Peñalolén'),
  ('providencia', 'Providencia'),
  ('pudahuel', 'Pudahuel'),
  ('quilicura', 'Quilicura'),
  ('quinta-normal', 'Quinta Normal'),
  ('recoleta', 'Recoleta'),
  ('renca', 'Renca'),
  ('san-joaquin', 'San Joaquín'),
  ('san-miguel', 'San Miguel'),
  ('san-ramon', 'San Ramón'),
  ('santiago', 'Santiago'),
  ('vitacura', 'Vitacura'),
  ('puente-alto', 'Puente Alto'),
  ('pirque', 'Pirque'),
  ('san-jose-de-maipo', 'San José de Maipo'),
  ('colina', 'Colina'),
  ('lampa', 'Lampa'),
  ('tiltil', 'Tiltil'),
  ('san-bernardo', 'San Bernardo'),
  ('buin', 'Buin'),
  ('calera-de-tango', 'Calera de Tango'),
  ('paine', 'Paine'),
  ('melipilla', 'Melipilla'),
  ('alhue', 'Alhué'),
  ('curacavi', 'Curacaví'),
  ('maria-pinto', 'María Pinto'),
  ('san-pedro', 'San Pedro'),
  ('talagante', 'Talagante'),
  ('el-monte', 'El Monte'),
  ('isla-de-maipo', 'Isla de Maipo'),
  ('padre-hurtado', 'Padre Hurtado'),
  ('penaflor', 'Peñaflor')
ON CONFLICT ("id") DO NOTHING;
