# certs/ — CA de Amazon RDS (SCRUM-107)

`rds-global-bundle.pem` es el bundle **público** de certificados raíz e intermedios de Amazon RDS
(todas las regiones). No es un secreto. El `Procfile` lo carga en el proceso `web` con
`NODE_EXTRA_CA_CERTS=/app/certs/rds-global-bundle.pem`, así `pg` (vía `@prisma/adapter-pg`)
verifica el certificado de RDS con `sslmode=require` sin desactivar la verificación.

> **Pendiente (SCRUM-107):** el archivo todavía NO está en el repo. La fábrica no pudo descargarlo
> con integridad verificable y no lo reconstruye de memoria ni lo copia de un sitio no oficial.
> Mientras falte, los tests de `tests/config/tlsTrust.test.ts` (AC-5/AC-6) fallan a propósito y
> el PR queda en borrador.

## Cómo agregarlo (dueño)

Única fuente válida: el truststore oficial de AWS.

```bash
cd <repo backend>
curl --fail --proto '=https' --tlsv1.2 -sS \
  -o certs/rds-global-bundle.pem \
  https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem

# Verificación
grep -c 'BEGIN CERTIFICATE' certs/rds-global-bundle.pem      # cantidad de certificados (>= 1)
grep -c 'PRIVATE KEY' certs/rds-global-bundle.pem            # debe ser 0
sha256sum certs/rds-global-bundle.pem                         # anotar en el PR
openssl crl2pkcs7 -nocrl -certfile certs/rds-global-bundle.pem \
  | openssl pkcs7 -print_certs -noout | grep -E '^subject=' | head   # "Amazon RDS ... Root CA ..."
npx jest tests/config/tlsTrust.test.ts                        # AC-4/5/6 en verde
```

- Compara el SHA-256 con una segunda descarga desde otra red (o la del reviewer) y con la
  documentación de AWS "Using SSL/TLS to encrypt a connection to a DB instance".
- Commit: `SCRUM-107: agregar bundle oficial de CA de RDS` en la rama del PR, con URL, SHA-256 y
  cantidad de certificados en la descripción del PR.

## Cuándo actualizarlo

AWS rota sus CA cada varios años y publica el bundle nuevo en la misma URL. Reemplaza el archivo con
el mismo procedimiento (PR propio, con SHA-256 y cantidad), antes de que RDS cambie la CA de la instancia.

## Prohibido

Apagar la verificación en lugar de confiar en la CA: prohibido `rejectUnauthorized: false`,
prohibido `sslmode=no-verify`, prohibido `uselibpqcompat`, prohibido `NODE_TLS_REJECT_UNAUTHORIZED=0`.
