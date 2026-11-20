release: node -e "require('./dist/config/env').loadEnv()" && npx prisma migrate deploy
web: NODE_EXTRA_CA_CERTS=/app/certs/rds-global-bundle.pem node dist/index.js
