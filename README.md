# backend-fenix-startup
## Datos de demo (SCRUM-189)

`npm run seed:demo` carga datos de demo para recorrer la app de punta a punta en el
**entorno de prueba** (Render + Neon, SCRUM-55). **No debe correr en producción.**

Variables (solo se indican los nombres; los valores los pone quien lo corre):

| Variable | Uso |
|---|---|
| `DATABASE_URL` | Base de destino (la de Neon del entorno de prueba). |
| `ALLOW_DEMO_SEED` | Debe valer `1`; si no, el script se niega a correr. |
| `DEMO_SEED_PASSWORD` | Contraseña de todos los usuarios demo (8 a 72 bytes). |

El script se niega a correr, sin conectarse ni escribir nada, si `NODE_ENV=production`, si
`ALLOW_DEMO_SEED` no es `1` o si falta `DEMO_SEED_PASSWORD`. No lee `.env`: las variables se
pasan en el comando. Contra Neon, desde `backend/` y con las migraciones ya aplicadas:

```bash
DATABASE_URL="$NEON_DATABASE_URL" ALLOW_DEMO_SEED=1 DEMO_SEED_PASSWORD="$DEMO_SEED_PASSWORD" npm run seed:demo
```

(`NEON_DATABASE_URL` y `DEMO_SEED_PASSWORD` exportadas antes en tu shell; no las escribas en
archivos del repo.)

**Qué crea:** 6 usuarios `@demo.fenix.invalid` (todos con `DEMO_SEED_PASSWORD`), 4 equipos
`[Demo] …` (capitán + 3 jugadores, con comunas), 4 canchas `[Demo] …` en Ñuñoa, San Miguel,
Providencia y La Florida, 9 partidos (propuestos, confirmados y cancelados; de la semana pasada y
de la próxima), 10 publicaciones del Muro, 10 comentarios y 20 "¡Vamos!". Al terminar imprime
cuántas filas creó y los emails de demo (nunca la contraseña).

**Idempotente:** reconoce lo que ya creó por claves naturales (email, nombre `[Demo]` + capitán o
dueño, cancha + inicio + dueño del partido, autor + texto) y no lo duplica; nunca borra ni modifica
filas que no creó. Los partidos se ubican en la semana en curso (lunes de Chile como ancla): correrlo
otra vez la misma semana no crea nada; correrlo otra semana agrega los partidos de esa semana.

## Invitación por enlace (SCRUM-193)

Contrato de la épica SCRUM-192 §1. Respuestas con el envelope de siempre (`{ status, data }`); los
códigos de error van en `errors[0].code`.

| Ruta | Quién | Notas |
|---|---|---|
| `GET /api/teams/:teamId/invite-link` | capitán | `{ link, joined }` (enlace vigente o `null`, y quiénes entraron por enlace) |
| `POST /api/teams/:teamId/invite-link` | capitán | devuelve el vigente o crea uno (7 días) |
| `POST /api/teams/:teamId/invite-link/rotate` | capitán | anula el anterior y crea otro |
| `GET /api/invites/:token` | público | sin correos ni datos de jugadores; 30/min por IP |
| `POST /api/invites/:token/accept` | con sesión | idempotente; 10/min por usuario |

- Errores de `/api/invites`: `404 INVITE_NOT_FOUND`, `410 INVITE_EXPIRED`, `410 INVITE_REVOKED`, `409 TEAM_FULL`.
- `url` = `<APP_BASE_URL>/i/<token>`. `APP_BASE_URL` es opcional (origen http/https sin path); si no
  está, se usa el primer origen de `CORS_ORIGINS`. Defínela cuando `CORS_ORIGINS` tenga más de un origen.
- El equipo hoy no tiene tope de plantel: `slotsLeft` y `maxMembers` salen en `null` y `TEAM_FULL` no
  se emite (ver `TEAM_MAX_MEMBERS` en `src/modules/invites/rules.ts`). **Pendiente de producto**: la
  parte del AC-3 "el enlace vence al completar cupos" no ocurre mientras no se defina un tope de
  plantel; hasta entonces el enlace solo vence a los 7 días o al anularse.
- Quitar a un miembro del equipo anula el enlace vigente (así no puede volver a entrar con él); el
  capitán obtiene uno nuevo con `POST …/invite-link`.
- Ninguna de las cinco rutas se cachea (`Cache-Control: no-store`).
- El token (256 bits) se guarda en claro en `team_invite_links` porque el capitán debe poder recuperar
  el enlace vigente; trátalo como dato sensible en respaldos y consultas.
