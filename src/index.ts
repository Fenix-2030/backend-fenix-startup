import 'dotenv/config';
import { createApp } from './app';
import { loadEnv } from './config/env';
import { prisma } from './config/prisma';

const env = loadEnv();
const app = createApp({
  corsOrigins: env.CORS_ORIGINS,
  cookieSecure: env.COOKIE_SECURE,
  jwtSecret: env.JWT_SECRET,
  trustProxy: env.TRUST_PROXY,
});

const server = app.listen(env.PORT, () => {
  console.log(`Fénix API escuchando en http://localhost:${env.PORT}`);
});

/** Cierre gracioso: cierra el servidor HTTP y desconecta Prisma antes de salir. */
function shutdown(signal: string): void {
  console.log(`Señal ${signal} recibida, cerrando servidor...`);
  server.close(() => {
    prisma
      .$disconnect()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
