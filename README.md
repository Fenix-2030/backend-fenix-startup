# backend-fenix-startup

## Enlaces para compartir canchas

Para obtener la vista previa de WhatsApp, comparte el enlace público
`<API_BASE_URL>/share/venues/<venueId>`. El HTML inicial incluye Open Graph y Twitter Card; al
abrirlo en un navegador redirige al detalle `/venues/<venueId>` de la app. Se usa la primera foto
de la cancha o, si no tiene, `venue-share-fallback.svg` del frontend. En producción,
`APP_BASE_URL` debe apuntar al origen público del frontend para que la redirección y la imagen
alternativa funcionen correctamente. Si no está definida, se usa el primer origen de
`CORS_ORIGINS`.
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

## Convocatoria del partido (SCRUM-226)

Contrato de gestión deportiva §4. Cada equipo de un partido tiene su convocatoria; nadie ve la del
rival. Respuestas con el envelope de siempre; los códigos de error van en `errors[0].code`.

| Ruta | Quién | Notas |
|---|---|---|
| `GET /api/matches/:matchId/callup` | miembro de uno de los dos equipos | `Callup` de su equipo (sin convocatoria: `players: []`); `notConvened` solo para el capitán |
| `PUT /api/matches/:matchId/callup` | capitán actual | `{ players: [{ userId, role }] }` reemplaza la lista (máx. 30, sin repetidos); conserva las respuestas |
| `POST /api/matches/:matchId/callup/response` | jugador convocado | `{ response: "voy" \| "no_puedo" }`; idempotente y se puede cambiar |

- Errores: `400 TEAM_REQUIRED` (integras los dos equipos y no enviaste `teamId`: query en GET, cuerpo en
  PUT y POST), `403` sin código (no eres capitán), `403 NOT_CONVENED`, `409 CALLUP_CLOSED` (el partido
  no está `propuesto` ni `confirmado`, o ya empezó; el GET responde igual con `closed: true`),
  `422 NOT_A_MEMBER`. Quien no integra ninguno de los dos equipos, o pide la del rival, recibe el
  mismo `404` que un partido inexistente.
- `players` sale ordenado: titulares, después banca; dentro de cada grupo por nombre.
- Quien deja el equipo pierde su convocatoria (FK con `ON DELETE CASCADE` hacia `TeamMember`): no
  aparece, no cuenta y no revive si vuelve a entrar.
- Notificaciones (categoría `partidos`, `team: null`): `MATCH_CALLUP` a cada recién convocado si el
  partido está `confirmado`; si la convocatoria se armó con el partido `propuesto`, a todos los
  convocados cuando el rival acepta. `MATCH_CALLUP_DECLINED` al capitán cuando alguien pasa a
  "no_puedo". Nunca al propio actor.
- Rate limit por usuario: 30 escrituras y 120 lecturas por minuto.
- Locks (ver `src/utils/dbLocks.ts`): membresía → fila del partido (`FOR SHARE`) → `match_callups`.
  No se toman locks de `Team` ni hay FKs a `Team`.

## Asistencia al partido (SCRUM-228)

Contrato de gestión deportiva §5. El capitán marca quiénes llegaron a un partido ya jugado. Solo la
ve el propio equipo; no genera notificaciones ni puntajes y no se publica.

| Ruta | Quién | Notas |
|---|---|---|
| `GET /api/matches/:matchId/attendance` | miembro de uno de los dos equipos | `Attendance` de su equipo; un jugador la ve en solo lectura |
| `PUT /api/matches/:matchId/attendance` | capitán actual | `{ players: [{ userId, attended }] }` reemplaza la asistencia; se puede corregir |

- Disponible solo si el partido está `confirmado`, ya terminó (`endAt <= ahora`) y no se cerró como
  "no se jugó"; si no, `409 ATTENDANCE_NOT_AVAILABLE` en las dos rutas.
- La lista (`players`) son los convocados del equipo si hay convocatoria (con su `role`); si no, los
  miembros actuales con `role: null`. Marcar a alguien fuera de la lista → `422 NOT_IN_LIST`.
- `attended`: `true` (llegó), `false` (faltó) o `null` (sin marcar). En el PUT, quien no viene o viene
  con `null` queda sin marcar; `players: []` borra la asistencia. Máximo 100 jugadores, sin repetidos.
- `teamId`, el 404 de quien no integra el equipo y `400 TEAM_REQUIRED`: igual que en la convocatoria.
- Quien deja el equipo pierde sus marcas (FK con `ON DELETE CASCADE` hacia `TeamMember`).
- Rate limit por usuario: 30 escrituras y 120 lecturas por minuto.
- Locks: capitanía → fila del partido (`FOR SHARE`) → `match_attendance`. Sin locks de `Team`.
