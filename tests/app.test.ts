import request from 'supertest';
import { createApp } from '../src/app';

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
});
