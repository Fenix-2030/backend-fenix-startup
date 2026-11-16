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
