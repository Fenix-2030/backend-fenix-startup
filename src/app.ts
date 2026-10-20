import express from 'express';

/**
 * Middleware de manejo de errores: responde SIEMPRE JSON consistente, sin
 * stack traces ni rutas locales en producción. Los errores de parseo de JSON
 * (express.json con body malformado) responden 400; el resto, 500 genérico.
 */
export function errorHandler(
  err: unknown,
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction,
): void {
  const isParseError =
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    (err as { type?: unknown }).type === 'entity.parse.failed';

  if (isParseError) {
    res.status(400).json({ status: 'error', message: 'JSON inválido en el body' });
    return;
  }

  const payload: Record<string, unknown> = {
    status: 'error',
    message: 'Internal server error',
  };
  if (process.env.NODE_ENV !== 'production' && err instanceof Error && err.stack) {
    payload.stack = err.stack;
  }
  res.status(500).json(payload);
}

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

  // Error handler SIEMPRE al final: captura errores de parseo y de rutas.
  app.use(errorHandler);

  return app;
}
