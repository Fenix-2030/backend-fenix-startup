import express from 'express';
import request from 'supertest';
import { errorHandler } from '../../src/app';
import { requireAllowedOrigin } from '../../src/middleware/requireAllowedOrigin';

/** App mínima: el middleware es reutilizable fuera de /api/auth. */
function buildApp(): express.Express {
  const app = express();
  app.use(requireAllowedOrigin(['https://fenix.app']));
  app.all('/recurso', (_req, res) => {
    res.status(200).json({ status: 'success' });
  });
  app.use(errorHandler);
  return app;
}

describe('requireAllowedOrigin', () => {
  const app = buildApp();

  it.each(['post', 'put', 'patch', 'delete'] as const)('%s con Origin ajeno → 403', async (method) => {
    const res = await request(app)[method]('/recurso').set('Origin', 'https://evil.example');
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ status: 'error', message: 'Origen no permitido' });
  });

  it.each(['post', 'put', 'patch', 'delete'] as const)('%s con Origin permitido → pasa', async (method) => {
    const res = await request(app)[method]('/recurso').set('Origin', 'https://fenix.app');
    expect(res.status).toBe(200);
  });

  it.each(['get', 'head', 'options'] as const)('%s (no cambia estado) con Origin ajeno → no se valida', async (method) => {
    const res = await request(app)[method]('/recurso').set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
  });

  it('Referer https con puerto por defecto explícito se normaliza al origin', async () => {
    const res = await request(app).post('/recurso').set('Referer', 'https://fenix.app:443/equipos');
    expect(res.status).toBe(200);
  });
});
