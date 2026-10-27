# Entorno de pruebas gratis (SCRUM-55)

Backend en **Render** (free), base en **Neon** (free) y frontend en **Netlify** (free).
Costo: US$0. Producción real sigue siendo Heroku + RDS (`docs/DEPLOY.md`); este entorno
no la reemplaza.

| Pieza | Plan | Límites que se notan |
|---|---|---|
| Render web service | Free | Se duerme tras 15 min sin tráfico; la primera visita tarda ~1 min en despertar. 750 h/mes. |
| Neon Postgres | Free | 1 GB por proyecto; se suspende a los 5 min sin uso y despierta en ~1 s. |
| Netlify | Free | Sobra para pruebas. |

> No uses la Postgres gratis de Render: vence a los 30 días. Neon no vence.

Cada merge a `develop` se despliega solo en Render y en Netlify.

---

## 1. Neon (base de datos)

1. <https://console.neon.tech> → **New project** → nombre `fenix-pruebas`, región
   **AWS US East (N. Virginia)**, Postgres 17.
2. **Connect** → desactiva **Connection pooling** → copia la *connection string*.
   Debe ser la directa (sin `-pooler` en el host) y terminar en `?sslmode=require`.
   Las migraciones de Prisma necesitan la conexión directa.
3. No la pegues en Jira ni en el chat: va directo a Render en el paso 2.

## 2. Render (backend)

1. <https://dashboard.render.com> → **New → Blueprint** → elige el repo del backend.
   Render lee `render.yaml` y propone el servicio `fenix-backend-pruebas`.
2. Te pide dos valores:
   - `DATABASE_URL`: la de Neon.
   - `CORS_ORIGINS`: la URL de Netlify (paso 3). Si aún no la tienes, pon
     `https://placeholder.netlify.app` y la corriges después en **Environment**.
3. **Apply**. El build compila, valida la configuración y corre las migraciones. Si algo
   falla, Render no publica y lo muestra en **Logs**.
4. Prueba: `https://fenix-backend-pruebas.onrender.com/api/health` → `{"status":"ok"}`.
   (El nombre exacto de la URL lo muestra Render arriba del servicio.)

`JWT_SECRET` lo genera Render solo. `GOOGLE_CLIENT_ID` ya viene en el archivo.

## 3. Netlify (frontend)

Ver `docs/STAGING.md` del repo del frontend. Al terminar, vuelve a Render y deja
`CORS_ORIGINS` con la URL exacta de Netlify (sin `/` final) → **Save, rebuild and deploy**.

## 4. Google

En Google Cloud → **Clientes → Fénix web → Orígenes de JavaScript autorizados**, agrega la
URL de Netlify. Sin eso el botón de Google muestra `origin_mismatch`.

---

## Qué esperar

- **Sesión en Safari/iPhone**: frontend y backend están en dominios distintos
  (`netlify.app` y `onrender.com`), así que la cookie de sesión es "de terceros". Safari
  la bloquea: al recargar la página se pierde la sesión. En Chrome funciona. Se arregla
  con dominio propio (`app.` y `api.` bajo el mismo dominio).
- **Primera carga lenta** si nadie entró en 15 min. Es el backend despertando.
- **Datos de prueba**: la base es solo para pruebas. Puedes borrarla y crearla de nuevo
  en Neon cuando quieras; el siguiente deploy vuelve a correr las migraciones.

## Verificar después del primer deploy

```bash
./scripts/smoke.sh https://fenix-backend-pruebas.onrender.com https://TU-SITIO.netlify.app
```

Pendiente de confirmar en Render: que el límite de intentos de login cuente por IP real
(`TRUST_PROXY=1`). Si en los logs todas las peticiones salen con la misma IP, sube
`TRUST_PROXY` a `2` en **Environment**.
