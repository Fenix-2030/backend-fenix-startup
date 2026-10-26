#!/usr/bin/env bash
# Smoke test post-deploy (SCRUM-21). Solo hace lecturas: no crea usuarios ni datos.
#
# Uso:
#   scripts/smoke.sh https://fenix-backend.herokuapp.com https://fenix-frontend.herokuapp.com
#
# 1er argumento: URL del backend. 2º (opcional): URL del frontend, que además
# debe estar en CORS_ORIGINS del backend.
set -uo pipefail

API="${1:?Falta la URL del backend (ej: https://fenix-backend.herokuapp.com)}"
API="${API%/}"
FRONT="${2:-}"
FRONT="${FRONT%/}"
FAILS=0

check() {
  local name="$1" got="$2" want="$3"
  if [[ "$got" == "$want" ]]; then
    echo "PASA  $name"
  else
    echo "FALLA $name (esperado: $want, obtenido: $got)"
    FAILS=$((FAILS + 1))
  fi
}

code() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$@"; }

check "health responde ok" "$(curl -s --max-time 20 "$API/api/health")" '{"status":"ok"}'
check "rutas privadas piden sesión" "$(code "$API/api/teams")" "401"
# Lee de la base (catálogo de comunas que carga una migración): detecta una conexión a RDS rota
# o migraciones sin aplicar, que /api/health no ve.
check "la API lee de la base (comunas)" \
  "$(curl -s --max-time 20 "$API/api/comunas" | grep -c '"id":"nunoa"')" "1"
check "origen ajeno no recibe CORS" \
  "$(curl -s -o /dev/null -D - --max-time 20 -X OPTIONS -H 'Origin: https://sitio-ajeno.example' \
      -H 'Access-Control-Request-Method: POST' "$API/api/auth/login" | grep -ci '^access-control-allow-origin')" "0"

if [[ -n "$FRONT" ]]; then
  check "CORS acepta al frontend" \
    "$(curl -s -o /dev/null -w '%header{access-control-allow-origin}' --max-time 20 -X OPTIONS \
        -H "Origin: $FRONT" -H 'Access-Control-Request-Method: POST' "$API/api/auth/login")" "$FRONT"
  check "frontend sirve la app" "$(code "$FRONT/")" "200"
  check "frontend resuelve rutas internas" "$(code "$FRONT/partidos")" "200"
fi

if [[ "$FAILS" -gt 0 ]]; then
  echo "$FAILS comprobación(es) fallaron. Revisa 'heroku logs --tail' y considera rollback (docs/DEPLOY.md)."
  exit 1
fi
echo "Smoke test OK."
