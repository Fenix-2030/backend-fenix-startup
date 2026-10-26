# CI con runner self-hosted en WSL (SCRUM-20)

Los dos repos (`backend-fenix-startup` y `frontend-fenix-startup`) corren su CI en un runner
**de la organización Fenix-2030** instalado en tu WSL. Un solo runner atiende a los dos repos.
Si no está encendido, los jobs quedan "Queued" hasta que lo levantes: no fallan ni se pierden.

Los workflows piden las etiquetas `self-hosted`, `linux` y `fenix`.

## Instalar el runner (una sola vez, en WSL)

1. En GitHub, abre **Fenix-2030 → Settings → Actions → Runners → New runner → New self-hosted
   runner** y elige **Linux / x64**. GitHub muestra los comandos con un token que dura 1 hora.
2. En la terminal de WSL:

   ```bash
   mkdir -p ~/actions-runner && cd ~/actions-runner
   # Pega aquí los comandos "Download" que muestra GitHub (curl + tar).
   ./config.sh --url https://github.com/Fenix-2030 --token EL_TOKEN_DE_GITHUB \
     --name wsl-fenix-1 --labels fenix --unattended
   ```

3. Déjalo corriendo como servicio para que arranque solo:

   ```bash
   sudo ./svc.sh install
   sudo ./svc.sh start
   sudo ./svc.sh status   # debe decir "active (running)"
   ```

   Si `svc.sh` dice que no hay systemd, actívalo en WSL: agrega a `/etc/wsl.conf`

   ```ini
   [boot]
   systemd=true
   ```

   y en PowerShell corre `wsl --shutdown`; vuelve a abrir Ubuntu y repite el paso 3.
   Sin servicio también funciona con `./run.sh`, pero se apaga al cerrar la terminal.

4. En **Settings → Actions → Runners** debe aparecer `wsl-fenix-1` en verde ("Idle").

Más capacidad: repite el paso 2 en otra carpeta (`~/actions-runner-2`) con `--name wsl-fenix-2`.

## Qué revisa cada repo

- **Backend**: typecheck, lint, tests unitarios (cobertura ≥ 60 %), `npm audit` y, si existe el
  secreto `TEST_DATABASE_URL`, tests de integración contra Postgres.
- **Frontend**: lint (0 warnings), tests (cobertura ≥ 60 %), build (`tsc` + vite) y `npm audit`.

## Tests de integración (backend, opcional pero recomendado)

Usan el Postgres 17 local de WSL con una base que **debe** llamarse `fenix_test`:

```bash
sudo -u postgres psql -c "CREATE DATABASE fenix_test OWNER fenix;"
```

Luego en **backend-fenix-startup → Settings → Secrets and variables → Actions → New repository
secret**: nombre `TEST_DATABASE_URL`, valor `postgresql://fenix:fenix@localhost:5432/fenix_test`.
Sin ese secreto, el paso de integración se salta y el resto del CI corre igual.

## Seguridad

El runner ejecuta el código de cada PR en tu máquina. Está bien mientras los repos sean privados
y solo los pueda modificar gente de confianza. No lo conectes a repos públicos.
