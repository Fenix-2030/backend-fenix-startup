# Migraciones: `lock_timeout` bajo `prisma migrate deploy` (SCRUM-121)

Reglas para escribir migraciones que toman locks fuertes (`ALTER TABLE`, `ADD CONSTRAINT`,
`CREATE INDEX`) sobre tablas en uso. Verificado con Prisma **7.10.1** y PostgreSQL **17.11**.
El chequeo estático `tests/migrations/lockTimeoutPattern.test.ts` (corre en `npm test`) exige este
patrón a toda migración posterior a `20261104200000_match_cancellation`.

## Por qué

Un `ALTER TABLE` pide `ACCESS EXCLUSIVE`. Si una transacción larga tiene la tabla tomada, el `ALTER`
queda en cola y **todas las consultas que llegan después también esperan detrás de él** (incluidas
las lecturas de `matches`). Con `lock_timeout = '5s'` la migración se cancela a los 5 s con `55P03`,
la fase release de Heroku falla y sigue activa la versión anterior. Después se reintenta el deploy.

## Cómo ejecuta Prisma 7.10.1 un `migration.sql` (observado en el log de Postgres)

- `migrate deploy` usa **una sola conexión** para todas las migraciones pendientes.
- Parte el archivo en sentencias y manda **cada una por separado, en autocommit**. **No** hay una
  transacción que envuelva la migración, aunque algunos comentarios de migraciones viejas digan
  "Prisma corre la migración en UNA transacción".
- Por eso un `SET LOCAL lock_timeout` suelto **no hace nada**: Postgres registra
  `WARNING: SET LOCAL can only be used in transaction blocks` y el `ALTER` siguiente corre sin timeout.
- Excepción que no hay que usar como garantía: si el archivo trae dollar-quoting (`DO $$ … $$`),
  Prisma lo manda entero en una sola consulta y ahí `SET LOCAL` sí rige. Así pasó con
  `20261103230000_matches_venue_no_overlap`. Es un detalle interno de Prisma que puede cambiar.

## Patrón (copiable)

```sql
-- LOCK: <qué lock toma y sobre qué tabla>. lock_timeout de 5 s para no quedar en cola
-- detrás de una transacción larga (patrón de docs/MIGRATIONS.md, SCRUM-121).
SET lock_timeout = '5s';

-- AlterTable
ALTER TABLE "matches" ADD COLUMN "nuevaColumna" INTEGER;

RESET lock_timeout;
```

- `SET lock_timeout` (de sesión) rige para todas las sentencias que siguen en esa conexión.
- `RESET lock_timeout;` al final es **obligatorio**: sin él el timeout se filtra a las migraciones
  siguientes del mismo `migrate deploy` (el chequeo estático lo exige). Si la migración falla, no
  importa: Prisma corta y la conexión se cierra.
- Si falla por el lock, Prisma muestra `P3018` con `Database error code: 55P03` y guarda el error en
  `_prisma_migrations.logs`. La migración queda **fallida** (`finished_at` NULL).

### Atomicidad: lo que el patrón no da

Cada sentencia se confirma por separado. Si la sentencia 3 falla, la 1 y la 2 **quedan aplicadas**.
Por eso:

1. Pon primero la sentencia que toma el lock fuerte, así un `55P03` no deja nada a medias.
2. Prefiere **una operación riesgosa por migración**. Si necesitas varias, escribe cada sentencia
   de forma idempotente (`IF NOT EXISTS`) para poder reaplicarla.

### Alternativa: `BEGIN; SET LOCAL …; COMMIT;`

```sql
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "matches" ADD COLUMN "a" INTEGER;
ALTER TABLE "matches" ADD COLUMN "b" INTEGER;
COMMIT;
```

El timeout rige y la migración es atómica. Pero si falla, Prisma intenta registrar el error en la
transacción abortada: la salida dice `current transaction is aborted, commands ignored until end of
transaction block` (no `55P03`), `_prisma_migrations.logs` queda vacío y el error real solo aparece
en el log de Postgres. Úsala solo si la migración necesita varias sentencias atómicas, y anótalo en
el encabezado del archivo. El chequeo estático la acepta.

### Recuperar una migración fallida

`migrate deploy` se niega a seguir (`P3009`) hasta resolverla. Revierte a mano lo que haya quedado
aplicado (ver el DOWN del encabezado), marca la migración con
`npx prisma migrate resolve --rolled-back <nombre>` y vuelve a desplegar.

## Migraciones existentes (no se tocan)

Estas 4 usan `SET LOCAL lock_timeout` suelto y por eso aplicaron **sin timeout** (salvo
`matches_venue_no_overlap`, ver arriba):

- `20261023120000_venue_comuna`
- `20261103123423_matches_venue_start_idx`
- `20261103230000_matches_venue_no_overlap`
- `20261104200000_match_cancellation`

Ya están aplicadas en producción. Reescribirlas no sirve y además molesta:
- `migrate deploy` no reaplica una migración ya registrada, así que el cambio nunca llegaría a prod
  (verificado: con el archivo editado, `deploy` y `status` responden "up to date").
- El checksum del archivo dejaría de coincidir con el guardado en `_prisma_migrations`, y
  `migrate dev` lo reporta como migración modificada en cada base de dev.

Quedan como están. El
chequeo estático las exime por nombre (corte: `20261104200000_match_cancellation`).

## Cómo comprobarlo

- `npm test`: el chequeo estático falla si una migración nueva usa `SET LOCAL lock_timeout` fuera de
  `BEGIN … COMMIT`, o `SET lock_timeout` sin `RESET`.
- `npm run test:integration` (`fenix_test`): `tests/integration/migrationLockTimeout.int.test.ts`
  aplica una migración de prueba con `migrate deploy` en un schema aislado. Comprueba que adentro
  `lock_timeout` vale `5s`. Comprueba también que, si otra conexión retiene `ACCESS SHARE`, el
  `ALTER` falla con `55P03` en unos 5 s y la migración queda fallida sin cambios.
- Log de Postgres después de `migrate deploy`: `grep "SET LOCAL" <log>` no debe mostrar nada
  para migraciones nuevas.
