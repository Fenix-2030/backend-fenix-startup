import express from 'express';

/**
 * Factory de la aplicación Express. No arranca el servidor ni lee env vars:
 * permite testear la app sin bindear un puerto (supertest).
 */
export function createApp(): express.Express {
  const app = express();

  app.use(express.json());

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  // Handler 404 genérico: responde JSON consistente en rutas inexistentes.
  app.use((_req, res) => {
    res.status(404).json({ status: 'error', message: 'Not found' });
  });

  return app;
}
