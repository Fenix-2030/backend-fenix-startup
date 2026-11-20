# Deploy a Heroku (SCRUM-21)

Runbook del backend. El frontend tiene el suyo en `frontend-fenix-startup/docs/DEPLOY.md`.
Los nombres `fenix-backend` y `fenix-frontend` son los acordados en el proyecto; si Heroku
no los deja (están tomados), usa los que te asigne y ajusta los comandos.

## Cómo funciona

- Heroku instala dependencias, corre `npm run build` (`prisma generate && tsc`) y poda las
  devDependencies. Por eso `prisma` está en `dependencies`: la fase release lo necesita.
- `Procfile`:
  - `release:` primero valida la configuración (`loadEnv()`) y después corre
    `prisma migrate deploy`, **antes** de activar la versión nueva. Si falta `DATABASE_URL`,
    `JWT_SECRET` o (en producción) `CORS_ORIGINS`, o si una migración falla, Heroku no activa el
    release y sigue sirviendo el anterior.
  - `web: NODE_EXTRA_CA_CERTS=/app/certs/rds-global-bundle.pem node dist/index.js` (vuelve a
    validar la configuración al arrancar y confía en la CA de RDS; ver "TLS hacia RDS").

## TLS hacia RDS (SCRUM-107)

- Con Prisma 7 + `@prisma/adapter-pg`, `pg` trata `?sslmode=require` como verificación completa
  (cadena + hostname) contra las CA de Node. La CA de RDS no es pública: sin agregarla, la app
  arranca pero **toda consulta falla** ("self-signed certificate" / "unable to verify") y responde 500.
- La CA viaja en el slug: `certs/rds-global-bundle.pem` (bundle oficial de AWS, ver
  `certs/README.md`) y el `Procfile` fija `NODE_EXTRA_CA_CERTS` en el proceso `web`.
  **No es config var de Heroku**: no hace falta `heroku config:set`, se despliega y se revierte
  con el código. `DATABASE_URL` no cambia (sigue `?sslmode=require`).
- `NODE_EXTRA_CA_CERTS` solo se lee al **arrancar** el proceso de Node: ponerla en `.env` no tiene
  efecto (dotenv carga después). En local, con un Postgres con CA propia, exportala en el shell:
  `NODE_EXTRA_CA_CERTS=/ruta/a/mi-ca.pem npm start`.
- La fase `release` no la necesita: `prisma migrate deploy` (motor de esquema) hoy no valida la CA
  (verificado con Prisma 7.10.1 contra un Postgres con CA privada).
- Prohibido apagar la verificación: prohibido `rejectUnauthorized: false`, prohibido
  `sslmode=no-verify`, prohibido `uselibpqcompat`, prohibido `NODE_TLS_REJECT_UNAUTHORIZED=0`.
  `tests/config/tlsTrust.test.ts` falla si aparecen en `src/`, `scripts/` o la config.
- Prueba con TLS real: Postgres con `ssl = on` y certificado firmado por una CA de prueba,
  `TEST_DATABASE_URL=.../fenix_test TEST_TLS_CA_FILE=/ruta/ca.crt npm run test:integration`
  (`tests/integration/tlsCa.int.test.ts`; sin `TEST_TLS_CA_FILE` se saltea con aviso).

## Precondiciones (una sola vez)

1. **Base de datos AWS RDS**, PostgreSQL **17**, con acceso público restringido o con la IP de
   salida de Heroku permitida. Crea un usuario propio para la app (no el maestro) y la base
   `fenix_prod`.
2. **App y variables** (desde tu WSL, con `heroku login` hecho):

   ```bash
   heroku create fenix-backend --region us
   heroku config:set -a fenix-backend \
     NODE_ENV=production \
     DATABASE_URL='postgresql://USUARIO:CLAVE@HOST-RDS:5432/fenix_prod?sslmode=require' \
     JWT_SECRET="$(openssl rand -base64 48)" \
     CORS_ORIGINS=https://fenix-frontend.herokuapp.com
   ```

   - `CORS_ORIGINS` es el origen exacto del frontend, sin barra final. Es obligatoria con
     `NODE_ENV=production`: sin ella el release falla (SCRUM-52).
   - `APP_BASE_URL` (opcional, SCRUM-193): origen de la app web con el que se arman los enlaces
     de invitación (`<origen>/i/<token>`). Sin ella se usa el primer origen de `CORS_ORIGINS`;
     defínela si `CORS_ORIGINS` lista más de un origen. Es pública, no es un secreto.
   - `GOOGLE_CLIENT_ID` (opcional, SCRUM-14): el client ID web de Google Cloud para
     "Continuar con Google". Es público, no es un secreto. Sin él el botón no aparece.
   - `COOKIE_SECURE` no hace falta: con `NODE_ENV=production` la cookie de sesión ya sale
     `Secure; SameSite=None`.
   - Nunca pegues estos valores en Jira, PRs ni el chat.

3. **SCRUM-26 mergeado** (`trust proxy`). Sin eso, el límite de intentos de login cuenta a
   todos los usuarios como una sola IP (la del router de Heroku).

## Deploy

Solo con autorización explícita del dueño ("Pasa a producción"). Se despliega `main`.

```bash
git fetch origin && git checkout main && git pull
heroku git:remote -a fenix-backend -r heroku-backend
git push heroku-backend main
heroku releases -a fenix-backend          # el último debe decir "Deploy …", no "release command failed"
scripts/smoke.sh https://fenix-backend.herokuapp.com https://fenix-frontend.herokuapp.com
```

**Verificación post-deploy de TLS a la base (SCRUM-107):** una request que lee la base (el paso
`GET /api/comunas` del smoke) responde **200, no 500**, y
`heroku logs -n 300 -a fenix-backend | grep -Ei "self-signed|unable to verify|certificate"` sale
vacío. Si aparecen errores de certificado: rollback de código (no apagar la verificación).

## Si algo falla

- **Release falló** (`release command failed`): la versión anterior sigue activa. Revisa
  `heroku releases:output -a fenix-backend` (una variable faltante, una migración o la conexión a RDS).
- **La app no arranca** (`H10 App crashed`): `heroku logs --tail -a fenix-backend`. Casi siempre
  es una variable faltante o mal escrita.
- **Rollback de código**: `heroku releases:rollback vNN -a fenix-backend`. No revierte
  migraciones; por eso las migraciones son aditivas.
- **Migración cancelada por `lock_timeout`** (`P3018`, `55P03`): otra transacción retenía la
  tabla. Para recuperarla y reintentar, sigue `docs/MIGRATIONS.md` (también trae el patrón de
  `lock_timeout` para migraciones nuevas).
- **`heroku config:set` que rompe el arranque**: Heroku revierte la config. Comprueba con
  `heroku config:get NOMBRE -a fenix-backend` después de cada cambio.
