import request from 'supertest';
import { AuthService } from '../../../src/modules/auth/service';
import {
  VALID_EMAIL,
  VALID_NOMBRE,
  VALID_PASSWORD,
  createTestApp,
  getRefreshTokenFromCookie,
} from '../../helpers/authTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

/**
 * SCRUM-25: hardening CSRF de /api/auth/* (la cookie refresh viaja con
 * SameSite=None en prod). Origin/Referer deben estar en la allowlist CORS.
 */
const ALLOWED = 'http://localhost:5173';
const FOREIGN = 'https://evil.example';
const FORBIDDEN_BODY = { status: 'error', message: 'Origen no permitido' };

const ENDPOINTS = ['register', 'login', 'refresh', 'logout'] as const;
type Endpoint = (typeof ENDPOINTS)[number];

const BODIES: Record<Endpoint, object> = {
  register: { email: VALID_EMAIL, password: VALID_PASSWORD, nombre: VALID_NOMBRE },
  login: { email: VALID_EMAIL, password: VALID_PASSWORD },
  refresh: {},
  logout: {},
};

describe('CSRF: validación de Origin/Referer en /api/auth/*', () => {
  let registerSpy: jest.SpyInstance;
  let loginSpy: jest.SpyInstance;
  let refreshSpy: jest.SpyInstance;

  beforeEach(() => {
    __resetMockPrisma();
    registerSpy = jest.spyOn(AuthService.prototype, 'register');
    loginSpy = jest.spyOn(AuthService.prototype, 'login');
    refreshSpy = jest.spyOn(AuthService.prototype, 'refresh');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function expectNoServiceCalls(): void {
    expect(registerSpy).not.toHaveBeenCalled();
    expect(loginSpy).not.toHaveBeenCalled();
    expect(refreshSpy).not.toHaveBeenCalled();
  }

  /**
   * Registra un usuario (sin Origin) y devuelve app + refresh token válido + su email.
   * SCRUM-91: email único por llamada. Si un caso excede su timeout, su registro puede terminar
   * después del `__resetMockPrisma()` del caso siguiente; con el mismo email eso daba 409 en cascada.
   */
  let seq = 0;
  async function setup(): Promise<{ app: ReturnType<typeof createTestApp>; refreshToken: string; email: string }> {
    seq += 1;
    const email = `csrf-${seq}@fenix.app`;
    const app = createTestApp();
    const res = await request(app)
      .post('/api/auth/register')
      .send({ ...BODIES.register, email });
    expect(res.status).toBe(201);
    registerSpy.mockClear();
    return { app, refreshToken: getRefreshTokenFromCookie(res), email };
  }

  function post(app: ReturnType<typeof createTestApp>, endpoint: Endpoint, refreshToken: string) {
    return request(app)
      .post(`/api/auth/${endpoint}`)
      .set('Cookie', `refreshToken=${refreshToken}`);
  }

  describe('origin permitido', () => {
    it.each([
      ['register', 201],
      ['login', 200],
      ['refresh', 200],
      ['logout', 204],
    ] as const)('POST /%s con Origin permitido → %i', async (endpoint, status) => {
      const { app, refreshToken, email } = await setup();
      const body =
        endpoint === 'register'
          ? { ...BODIES.register, email: `otro-${email}` }
          : endpoint === 'login'
            ? { ...BODIES.login, email }
            : BODIES[endpoint];

      const res = await post(app, endpoint, refreshToken).set('Origin', ALLOWED).send(body);

      expect(res.status).toBe(status);
      expect(res.headers['set-cookie']).toBeDefined();
      expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
    });
  });

  describe('origin ajeno', () => {
    it.each(ENDPOINTS)('POST /%s con Origin ajeno → 403 sin Set-Cookie ni llamada al servicio', async (endpoint) => {
      const { app, refreshToken } = await setup();

      const res = await post(app, endpoint, refreshToken).set('Origin', FOREIGN).send(BODIES[endpoint]);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(FORBIDDEN_BODY);
      expect(res.headers['set-cookie']).toBeUndefined();
      expectNoServiceCalls();
    });

    it('rechaza antes de parsear el body: JSON malformado desde origin ajeno → 403 (no 400)', async () => {
      const app = createTestApp();
      const res = await request(app)
        .post('/api/auth/login')
        .set('Origin', FOREIGN)
        .set('Content-Type', 'application/json')
        .send('{"email":');

      expect(res.status).toBe(403);
      expect(res.body).toEqual(FORBIDDEN_BODY);
    });

    it('rechaza antes del rate limit: los 403 no consumen la cuota del limiter', async () => {
      const app = createTestApp();
      for (let i = 0; i < 12; i += 1) {
        const rejected = await request(app).post('/api/auth/login').set('Origin', FOREIGN).send(BODIES.login);
        expect(rejected.status).toBe(403);
      }
      const res = await request(app).post('/api/auth/login').set('Origin', ALLOWED).send(BODIES.login);
      // Límite 10/min: tras 12 rechazos, un login legítimo NO es 429 (usuario inexistente → 401).
      expect(res.status).toBe(401);
    });

    it('Origin: null → 403', async () => {
      const { app, refreshToken } = await setup();
      const res = await post(app, 'refresh', refreshToken).set('Origin', 'null');

      expect(res.status).toBe(403);
      expect(res.body).toEqual(FORBIDDEN_BODY);
      expect(res.headers['set-cookie']).toBeUndefined();
      expectNoServiceCalls();
    });

    it.each([
      ['mayúsculas en el host', 'http://LOCALHOST:5173'],
      ['mayúsculas en el scheme', 'HTTP://localhost:5173'],
      ['otro puerto', 'http://localhost:5174'],
      ['sin puerto', 'http://localhost'],
      ['otro scheme', 'https://localhost:5173'],
      ['barra final', 'http://localhost:5173/'],
      ['con path', 'http://localhost:5173/login'],
      ['subdominio', 'http://evil.localhost:5173'],
      ['sufijo', 'http://localhost:5173.evil.example'],
      ['vacío', ''],
    ])('comparación estricta: Origin con %s → 403', async (_caso, origin) => {
      const { app, refreshToken } = await setup();
      const res = await post(app, 'refresh', refreshToken).set('Origin', origin);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(FORBIDDEN_BODY);
      expectNoServiceCalls();
    });

    it('si hay Origin ajeno, un Referer permitido NO lo salva (Origin tiene prioridad)', async () => {
      const { app, refreshToken } = await setup();
      const res = await post(app, 'refresh', refreshToken)
        .set('Origin', FOREIGN)
        .set('Referer', `${ALLOWED}/login`);

      expect(res.status).toBe(403);
      expectNoServiceCalls();
    });
  });

  describe('fallback a Referer (sin Origin)', () => {
    it('Referer con origin permitido (con path y query) → pasa', async () => {
      const { app, refreshToken } = await setup();
      const res = await post(app, 'refresh', refreshToken).set('Referer', `${ALLOWED}/equipos?tab=1`);

      expect(res.status).toBe(200);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it('Referer de origin ajeno → 403 sin Set-Cookie', async () => {
      const { app, refreshToken } = await setup();
      const res = await post(app, 'logout', refreshToken).set('Referer', `${FOREIGN}/ataque.html`);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(FORBIDDEN_BODY);
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it.each([
      ['no es URL', 'no-es-una-url'],
      ['relativa', '/login'],
      ['scheme no http(s)', 'file:///etc/passwd'],
      ['vacío', ''],
    ])('Referer inválido (%s) → 403', async (_caso, referer) => {
      const { app, refreshToken } = await setup();
      const res = await post(app, 'refresh', refreshToken).set('Referer', referer);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(FORBIDDEN_BODY);
      expectNoServiceCalls();
    });
  });

  describe('sin Origin ni Referer', () => {
    it.each([
      ['register', 201],
      ['login', 200],
    ] as const)('POST /%s sin cabeceras (cliente no-browser) → %i', async (endpoint, status) => {
      const { app, refreshToken, email } = await setup();
      const body =
        endpoint === 'register' ? { ...BODIES.register, email: `otro-${email}` } : { ...BODIES.login, email };

      const res = await post(app, endpoint, refreshToken).send(body);

      expect(res.status).toBe(status);
    });

    // Review de seguridad O1: las rutas que usan la cookie fallan cerrado sin cabeceras.
    it.each(['refresh', 'logout'] as const)('POST /%s sin cabeceras → 403 sin efectos', async (endpoint) => {
      const { app, refreshToken } = await setup();

      const res = await post(app, endpoint, refreshToken);

      expect(res.status).toBe(403);
      expect(res.body).toEqual(FORBIDDEN_BODY);
      expect(res.headers['set-cookie']).toBeUndefined();
      expectNoServiceCalls();
    });

    // O4: variantes de ruta que Express también enruta al handler (case-insensitive, barra final).
    it.each(['/API/AUTH/refresh', '/api/auth/refresh/', '/Api/Auth/Logout'])(
      'POST %s sin cabeceras → 403 (mismo matching que el router)',
      async (path) => {
        const { app, refreshToken } = await setup();

        const res = await request(app).post(path).set('Cookie', `refreshToken=${refreshToken}`);

        expect(res.status).toBe(403);
        expectNoServiceCalls();
      },
    );

    it.each(['/API/AUTH/refresh', '/api/auth/refresh/'])('POST %s con Origin ajeno → 403', async (path) => {
      const { app, refreshToken } = await setup();

      const res = await request(app).post(path).set('Origin', 'https://evil.example').set('Cookie', `refreshToken=${refreshToken}`);

      expect(res.status).toBe(403);
      expectNoServiceCalls();
    });
  });

  describe('preflight CORS', () => {
    it.each(ENDPOINTS)('OPTIONS /%s desde origin permitido → 204 con cabeceras CORS', async (endpoint) => {
      const app = createTestApp();
      const res = await request(app)
        .options(`/api/auth/${endpoint}`)
        .set('Origin', ALLOWED)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type');

      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBe(ALLOWED);
      expect(res.headers['access-control-allow-credentials']).toBe('true');
    });

    it('OPTIONS desde origin ajeno → no es 403 (lo resuelve CORS: sin Allow-Origin)', async () => {
      const app = createTestApp();
      const res = await request(app)
        .options('/api/auth/login')
        .set('Origin', FOREIGN)
        .set('Access-Control-Request-Method', 'POST');

      expect(res.status).toBe(204);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });
  });

  it('otros routers no se ven afectados: /api/teams con Origin ajeno sigue respondiendo 401 (bearer)', async () => {
    const app = createTestApp();
    const res = await request(app).post('/api/teams').set('Origin', FOREIGN).send({});

    expect(res.status).toBe(401);
  });

  it('la allowlist es la de CORS_ORIGINS: con varios orígenes acepta cualquiera de ellos', async () => {
    const { createApp } = await import('../../../src/app');
    const app = createApp({
      jwtSecret: 'x'.repeat(40),
      corsOrigins: ['https://fenix.app', 'https://www.fenix.app:8443'],
    });

    const ok = await request(app).post('/api/auth/logout').set('Origin', 'https://www.fenix.app:8443');
    expect(ok.status).toBe(204);
    const ko = await request(app).post('/api/auth/logout').set('Origin', 'http://localhost:5173');
    expect(ko.status).toBe(403);
  });
});
