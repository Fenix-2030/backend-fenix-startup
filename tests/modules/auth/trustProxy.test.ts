import request from 'supertest';
import { RATE_LIMIT_MESSAGE } from '../../../src/modules/auth/routes';
import { createTestApp } from '../../helpers/authTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

/**
 * SCRUM-26: detrás del router de Heroku todas las requests llegan desde la IP
 * del proxy, que agrega la IP real del cliente al final de X-Forwarded-For.
 * Con trust proxy = 1 el rate limit (10/min) es POR CLIENTE; sin él colapsa en
 * un bucket global y 10 intentos de cualquiera bloquean a todos.
 */
const BAD_LOGIN = { email: 'x@fenix.app', password: 'x'.repeat(73) }; // falla validación, sin bcrypt

async function exhaust(app: ReturnType<typeof createTestApp>, clientIp: string): Promise<void> {
  for (let i = 0; i < 10; i += 1) {
    const res = await request(app).post('/api/auth/login').set('X-Forwarded-For', clientIp).send(BAD_LOGIN);
    expect(res.status).toBe(400);
  }
}

describe('rate limit detrás de un proxy (SCRUM-26)', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('con trustProxy=1 el límite es por cliente: agotar el de un cliente no bloquea a otro', async () => {
    const app = createTestApp({ trustProxy: 1 });
    await exhaust(app, '203.0.113.10');

    const blocked = await request(app).post('/api/auth/login').set('X-Forwarded-For', '203.0.113.10').send(BAD_LOGIN);
    expect(blocked.status).toBe(429);
    expect(blocked.body.message).toBe(RATE_LIMIT_MESSAGE);

    const otherClient = await request(app).post('/api/auth/login').set('X-Forwarded-For', '198.51.100.7').send(BAD_LOGIN);
    expect(otherClient.status).toBe(400);
  }, 15000);

  it('con trustProxy=1 un cliente no evade el límite falsificando X-Forwarded-For: cuenta la IP que agrega el proxy (la última)', async () => {
    const app = createTestApp({ trustProxy: 1 });
    // El atacante antepone IPs inventadas; el proxy siempre agrega la real al final.
    for (let i = 0; i < 10; i += 1) {
      const res = await request(app)
        .post('/api/auth/login')
        .set('X-Forwarded-For', `10.0.0.${i}, 203.0.113.10`)
        .send(BAD_LOGIN);
      expect(res.status).toBe(400);
    }
    const res = await request(app).post('/api/auth/login').set('X-Forwarded-For', '10.9.9.9, 203.0.113.10').send(BAD_LOGIN);
    expect(res.status).toBe(429);
  }, 15000);

  it('sin trust proxy (default) X-Forwarded-For se ignora: todo cuenta como la IP de la conexión', async () => {
    const app = createTestApp();
    await exhaust(app, '203.0.113.10');

    const otherHeader = await request(app).post('/api/auth/login').set('X-Forwarded-For', '198.51.100.7').send(BAD_LOGIN);
    expect(otherHeader.status).toBe(429);
  }, 15000);
});
