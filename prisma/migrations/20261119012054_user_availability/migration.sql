-- SCRUM-224 (épica SCRUM-217, contrato de gestión deportiva §3): disponibilidad
-- semanal del jugador (día 1 = lunes … 7 = domingo; franja manana | tarde | noche).
--
-- Aditiva: 2 tablas NUEVAS con sus PK, FK y CHECK. No modifica columnas ni filas
-- de tablas existentes. El código anterior no las lee.
--   1. "user_availability": cabecera, 0..1 fila por usuario. Que exista la fila
--      significa "guardó su disponibilidad alguna vez" (también si guardó una
--      lista vacía); "updatedAt" = cuándo la guardó por última vez.
--   2. "user_availability_slots": una fila por casilla marcada. PK compuesta
--      ("userId", "day", "slot") = sin casillas repetidas; con los CHECK, a lo
--      sumo 21 filas por usuario. Su FK va a la cabecera (no a "users"): no puede
--      haber casillas de alguien sin cabecera.
--
-- CHECK (Prisma no los modela; el schema engine los ignora, sin drift):
--   user_availability_slots_day_check:  "day" entre 1 y 7.
--   user_availability_slots_slot_check: "slot" ∈ manana | tarde | noche.
--   Las dos columnas son NOT NULL, así que ningún CHECK puede evaluar a NULL.
--
-- FKs: "users" → cabecera → casillas, todas ON DELETE CASCADE (dato personal: si
-- la cuenta se borra, su disponibilidad también). Ninguna FK a "Team": guardar
-- la disponibilidad no toma FOR KEY SHARE sobre equipos (lección de SCRUM-192).
-- Sin índices extra: todas las lecturas entran por "userId", que es el prefijo
-- de las dos PK.
--
-- Reversible:
--   UP:   este archivo.
--   DOWN (en este orden; el código anterior no lee estas tablas):
--   DROP TABLE "user_availability_slots";
--   DROP TABLE "user_availability";
--   y des-registrar la migración para que `migrate deploy` la vuelva a aplicar:
--   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261119012054_user_availability'
--   OJO: el DOWN borra la disponibilidad que hayan guardado los jugadores.
--
-- LOCK: la FK de la cabecera toma SHARE ROW EXCLUSIVE sobre "users" (bloquea
-- escrituras, no lecturas; instantáneo porque la tabla nueva está vacía). Varias
-- sentencias deben quedar atómicas (tablas + FKs + CHECKs: nunca una ventana con
-- la tabla creada y sin sus CHECK), así que se usa la alternativa
-- BEGIN; SET LOCAL …; COMMIT; de docs/MIGRATIONS.md (SCRUM-121). Si falla por
-- lock (55P03), la salida de Prisma dirá "current transaction is aborted" y el
-- error real queda en el log de Postgres; no queda nada a medias.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- CreateTable
CREATE TABLE "user_availability" (
    "userId" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "user_availability_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "user_availability_slots" (
    "userId" TEXT NOT NULL,
    "day" INTEGER NOT NULL,
    "slot" TEXT NOT NULL,

    CONSTRAINT "user_availability_slots_pkey" PRIMARY KEY ("userId","day","slot")
);

-- AddForeignKey
ALTER TABLE "user_availability" ADD CONSTRAINT "user_availability_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_availability_slots" ADD CONSTRAINT "user_availability_slots_userId_fkey" FOREIGN KEY ("userId") REFERENCES "user_availability"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- CHECK de dominio de la casilla
ALTER TABLE "user_availability_slots" ADD CONSTRAINT "user_availability_slots_day_check" CHECK ("day" BETWEEN 1 AND 7);

ALTER TABLE "user_availability_slots" ADD CONSTRAINT "user_availability_slots_slot_check" CHECK ("slot" IN ('manana', 'tarde', 'noche'));

COMMIT;
