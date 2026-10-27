-- SCRUM-14 · Inicio de sesión con Google. Migración ADITIVA y reversible:
-- no borra datos; las cuentas existentes quedan igual (googleSub NULL).

-- Cuentas que entran solo con Google no tienen contraseña.
ALTER TABLE "users" ALTER COLUMN "passwordHash" DROP NOT NULL;

-- Identificador estable de la cuenta de Google (claim `sub`).
ALTER TABLE "users" ADD COLUMN "googleSub" TEXT;
CREATE UNIQUE INDEX "users_googleSub_key" ON "users"("googleSub");

-- Corte de sesiones: refresh tokens emitidos antes de este instante se rechazan.
ALTER TABLE "users" ADD COLUMN "sessionsValidAfter" TIMESTAMP(3);

-- DOWN (manual, solo si no hay cuentas sin contraseña):
--   DROP INDEX "users_googleSub_key";
--   ALTER TABLE "users" DROP COLUMN "googleSub", DROP COLUMN "sessionsValidAfter";
--   ALTER TABLE "users" ALTER COLUMN "passwordHash" SET NOT NULL;
