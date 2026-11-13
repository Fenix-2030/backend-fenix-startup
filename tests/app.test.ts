import express from 'express';
import request from 'supertest';
import { createApp, errorHandler } from '../src/app';
import { ApiError } from '../src/utils/httpError';

describe('createApp', () => {
  const app = createApp();

  it('GET /api/health responde 200 con { status: "ok" }', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body).toEqual({ status: 'ok' });
  });

  it('ruta inexistente responde 404 con JSON consistente', async () => {
    const res = await request(app).get('/api/no-existe');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Not found' });
  });

  it('body JSON malformado responde 400 JSON (no HTML con stack ni rutas locales)', async () => {
    const res = await request(app)
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send('{"broken":');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body).toEqual({ status: 'error', message: 'JSON inválido en el body' });
  });

  it('SCRUM-176: el parser JSON no usa reviver (costo de parseo sin recorrido por valor, G4) y el NUL pasa a la capa de validación', async () => {
    const parse = jest.spyOn(JSON, 'parse');
    try {
      const res = await request(app).post('/api/health').set('Content-Type', 'application/json').send('{"name":"a\\u0000b","n":[1,2,3]}');
      // Sin reviver, el NUL no corta en el parser: /api/health no acepta POST → 404 JSON, nunca 400 de parseo ni 500.
      expect(res.status).toBe(404);
      const bodyParserCalls = parse.mock.calls.filter(([text]) => typeof text === 'string' && text.includes('"name"'));
      expect(bodyParserCalls).toHaveLength(1);
      expect(bodyParserCalls[0][1]).toBeUndefined();
    } finally {
      parse.mockRestore();
    }
  });

  it('body que excede el límite responde 413 JSON con mensaje fijo', async () => {
    const res = await request(app)
      .post('/api/health')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify({ big: 'x'.repeat(200 * 1024) }));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ status: 'error', message: 'El body excede el tamaño permitido' });
  });

  it('CORS: refleja el origin permitido y habilita credentials', async () => {
    const res = await request(app).get('/api/health').set('Origin', 'http://localhost:5173');
    expect(res.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('CORS: NO refleja origins no permitidos', async () => {
    const res = await request(app).get('/api/health').set('Origin', 'http://evil.example');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('errorHandler', () => {
  // Mini-app que lanza un error interno en una ruta para ejercitar el handler.
  const errorApp = express();
  errorApp.get('/boom', (_req, _res, next) => next(new Error('boom con detalle interno')));
  errorApp.get('/api-error', (_req, _res, next) =>
    next(new ApiError(400, 'Datos inválidos', [{ field: 'email', message: 'El email es inválido' }])),
  );
  errorApp.get('/client-error', (_req, _res, next) =>
    next(Object.assign(new Error('detalle interno 4xx'), { statusCode: 415 })),
  );
  errorApp.get('/bad-status', (_req, _res, next) =>
    next(Object.assign(new Error('status fuera de rango'), { status: 302 })),
  );
  errorApp.use(errorHandler);

  const originalNodeEnv = process.env.NODE_ENV;
  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('errores genéricos responden 500 JSON con mensaje sin detalles internos', async () => {
    process.env.NODE_ENV = 'development';
    const res = await request(errorApp).get('/boom');
    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Internal server error');
  });

  it('ApiError responde su status con envelope y errors[] de validación', async () => {
    const res = await request(errorApp).get('/api-error');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Datos inválidos',
      errors: [{ field: 'email', message: 'El email es inválido' }],
    });
  });

  it('errores 4xx de librerías (statusCode) responden su status con mensaje genérico, sin el message interno', async () => {
    const res = await request(errorApp).get('/client-error');
    expect(res.status).toBe(415);
    expect(res.body).toEqual({ status: 'error', message: 'Solicitud inválida' });
  });

  it('un status fuera de 4xx no se respeta: cae al 500 genérico', async () => {
    const res = await request(errorApp).get('/bad-status');
    expect(res.status).toBe(500);
    expect(res.body.message).toBe('Internal server error');
  });

  it('en desarrollo incluye el stack (para debugging local)', async () => {
    process.env.NODE_ENV = 'development';
    const res = await request(errorApp).get('/boom');
    expect(res.body.stack).toContain('boom con detalle interno');
  });

  it('en producción NO incluye stack trace ni detalles del error', async () => {
    process.env.NODE_ENV = 'production';
    const res = await request(errorApp).get('/boom');
    expect(res.status).toBe(500);
    expect(res.body.stack).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain('boom con detalle interno');
  });
});
