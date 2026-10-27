import jwt from 'jsonwebtoken';
import request from 'supertest';
import type { GoogleIdentity, GoogleVerifier } from '../../../src/modules/auth/google';
import { GOOGLE_INVALID_MESSAGE } from '../../../src/modules/auth/google';
import { GOOGLE_UNAVAILABLE_MESSAGE } from '../../../src/modules/auth/routes';
import {
  GOOGLE_CONFLICT_MESSAGE,
  GOOGLE_ONLY_MESSAGE,
  GOOGLE_UNVERIFIED_MESSAGE,
} from '../../../src/modules/auth/service';
import { ApiError } from '../../../src/utils/httpError';
import {
  TEST_JWT_SECRET,
  VALID_EMAIL,
  VALID_NOMBRE,
  VALID_PASSWORD,
  createTestApp,
  getRefreshTokenFromCookie,
  getSetCookieHeader,
} from '../../helpers/authTestUtils';
import { __resetMockPrisma, __storedUserByEmail, __storedUsers } from '../../helpers/prismaMock';

const ORIGIN = 'http://localhost:5173';
const CREDENTIAL = 'header.payload-de-google-de-prueba.firma';

/** Verificador falso: cada credencial devuelve la identidad que el test indique. */
function fakeVerifier(identity: Partial<GoogleIdentity> = {}): GoogleVerifier {
  return async () => ({
    sub: 'google-sub-123',
    email: 'ana.capitana@gmail.com',
    emailVerified: true,
    name: 'Ana Capitana',
    ...identity,
  });
}

function postGoogle(app: ReturnType<typeof createTestApp>, body: object = { credential: CREDENTIAL }) {
  return request(app).post('/api/auth/google').set('Origin', ORIGIN).send(body);
}

describe('POST /api/auth/google (SCRUM-14)', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('sin GOOGLE_CLIENT_ID configurado responde 503 y no crea nada', async () => {
    const res = await postGoogle(createTestApp());
    expect(res.status).toBe(503);
    expect(res.body.message).toBe(GOOGLE_UNAVAILABLE_MESSAGE);
    expect(__storedUsers()).toHaveLength(0);
  });

  it.each([{}, { credential: '' }, { credential: 123 }, { credential: 'corta' }])(
    'credencial ausente o inválida → 400 (%j)',
    async (body) => {
      const res = await postGoogle(createTestApp({ googleVerifier: fakeVerifier() }), body);
      expect(res.status).toBe(400);
      expect(res.body.errors?.[0]?.field).toBe('credential');
    },
  );

  it('correo nuevo → 201, crea la cuenta sin contraseña, con el nombre de Google y la cookie de sesión', async () => {
    const res = await postGoogle(createTestApp({ googleVerifier: fakeVerifier() }));

    expect(res.status).toBe(201);
    expect(res.body.data.isNewUser).toBe(true);
    expect(res.body.data.user).toMatchObject({ email: 'ana.capitana@gmail.com', nombre: 'Ana Capitana', comunas: [] });
    expect(res.body.data.user).not.toHaveProperty('passwordHash');
    expect(res.body.data.user).not.toHaveProperty('googleSub');
    expect(typeof res.body.data.accessToken).toBe('string');
    expect(getSetCookieHeader(res)).toMatch(/refreshToken=.+HttpOnly/);
    const stored = __storedUserByEmail('ana.capitana@gmail.com');
    expect(stored?.passwordHash).toBeNull();
    expect(stored?.googleSub).toBe('google-sub-123');
  });

  it('segunda vez con la misma cuenta de Google → 200, misma cuenta, isNewUser=false', async () => {
    const app = createTestApp({ googleVerifier: fakeVerifier() });
    const first = await postGoogle(app);
    const second = await postGoogle(app);

    expect(second.status).toBe(200);
    expect(second.body.data.isNewUser).toBe(false);
    expect(second.body.data.user.id).toBe(first.body.data.user.id);
    expect(__storedUsers()).toHaveLength(1);
  });

  it('el correo se normaliza: mayúsculas y espacios de Google caen en la misma cuenta', async () => {
    const app = createTestApp({ googleVerifier: fakeVerifier({ email: '  Ana.Capitana@GMAIL.com ' }) });
    const res = await postGoogle(app);
    expect(res.body.data.user.email).toBe('ana.capitana@gmail.com');
  });

  describe('cuenta existente con email y contraseña', () => {
    async function registerWithPassword(app: ReturnType<typeof createTestApp>) {
      const res = await request(app)
        .post('/api/auth/register')
        .set('Origin', ORIGIN)
        .send({ email: VALID_EMAIL, password: VALID_PASSWORD, nombre: VALID_NOMBRE });
      expect(res.status).toBe(201);
      return res;
    }

    it('mismo correo verificado → se une a esa cuenta (mismo id y nombre), sin duplicar usuarios', async () => {
      const app = createTestApp({ googleVerifier: fakeVerifier({ email: 'CAPITAN@fenix.app', name: 'Otro Nombre' }) });
      const reg = await registerWithPassword(app);

      const res = await postGoogle(app);

      expect(res.status).toBe(200);
      expect(res.body.data.isNewUser).toBe(false);
      expect(res.body.data.user.id).toBe(reg.body.data.user.id);
      expect(res.body.data.user.nombre).toBe(VALID_NOMBRE);
      expect(__storedUsers()).toHaveLength(1);
    });

    it('al unirse se desactiva la contraseña: el login con contraseña explica que use Google', async () => {
      const app = createTestApp({ googleVerifier: fakeVerifier({ email: VALID_EMAIL }) });
      await registerWithPassword(app);
      await postGoogle(app);

      expect(__storedUserByEmail(VALID_EMAIL)?.passwordHash).toBeNull();
      const login = await request(app)
        .post('/api/auth/login')
        .set('Origin', ORIGIN)
        .send({ email: VALID_EMAIL, password: VALID_PASSWORD });
      expect(login.status).toBe(401);
      expect(login.body.message).toBe(GOOGLE_ONLY_MESSAGE);
    });

    it('al unirse se cortan las sesiones previas: un refresh anterior deja de valer, el nuevo sí', async () => {
      const app = createTestApp({ googleVerifier: fakeVerifier({ email: VALID_EMAIL }) });
      const reg = await registerWithPassword(app);
      // Refresh emitido "antes" de vincular (iat 1 minuto atrás), como el de quien registró el correo.
      const oldRefresh = jwt.sign({ type: 'refresh', iat: Math.floor(Date.now() / 1000) - 60 }, TEST_JWT_SECRET, {
        algorithm: 'HS256',
        subject: reg.body.data.user.id,
        expiresIn: '7d',
      });

      const linked = await postGoogle(app);
      expect(__storedUserByEmail(VALID_EMAIL)?.sessionsValidAfter).toBeInstanceOf(Date);

      const stale = await request(app)
        .post('/api/auth/refresh')
        .set('Origin', ORIGIN)
        .set('Cookie', `refreshToken=${oldRefresh}`);
      expect(stale.status).toBe(401);

      const fresh = await request(app)
        .post('/api/auth/refresh')
        .set('Origin', ORIGIN)
        .set('Cookie', `refreshToken=${getRefreshTokenFromCookie(linked)}`);
      expect(fresh.status).toBe(200);
    });

    it('si el correo ya está unido a OTRA cuenta de Google → 409 y no cambia nada', async () => {
      const first = createTestApp({ googleVerifier: fakeVerifier({ email: VALID_EMAIL, sub: 'sub-original' }) });
      await registerWithPassword(first);
      await postGoogle(first);

      const other = createTestApp({ googleVerifier: fakeVerifier({ email: VALID_EMAIL, sub: 'sub-intruso' }) });
      const res = await postGoogle(other);

      expect(res.status).toBe(409);
      expect(res.body.message).toBe(GOOGLE_CONFLICT_MESSAGE);
      expect(__storedUserByEmail(VALID_EMAIL)?.googleSub).toBe('sub-original');
    });

    it('registrarse con contraseña usando un correo que ya entra con Google → 409', async () => {
      const app = createTestApp({ googleVerifier: fakeVerifier({ email: VALID_EMAIL }) });
      await postGoogle(app);
      const res = await request(app)
        .post('/api/auth/register')
        .set('Origin', ORIGIN)
        .send({ email: VALID_EMAIL, password: VALID_PASSWORD, nombre: VALID_NOMBRE });
      expect(res.status).toBe(409);
    });
  });

  it('correo de Google sin verificar → 401 y no se crea ni se une ninguna cuenta', async () => {
    const res = await postGoogle(createTestApp({ googleVerifier: fakeVerifier({ emailVerified: false }) }));
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(GOOGLE_UNVERIFIED_MESSAGE);
    expect(__storedUsers()).toHaveLength(0);
  });

  it('token de Google inválido (verificador falla) → 401 sin crear nada', async () => {
    const failing: GoogleVerifier = async () => {
      throw new ApiError(401, GOOGLE_INVALID_MESSAGE);
    };
    const res = await postGoogle(createTestApp({ googleVerifier: failing }));
    expect(res.status).toBe(401);
    expect(res.body.message).toBe(GOOGLE_INVALID_MESSAGE);
    expect(__storedUsers()).toHaveLength(0);
  });

  it('desde un origen ajeno → 403 (guard CSRF) sin llamar a Google', async () => {
    const verifier = jest.fn(fakeVerifier());
    const res = await request(createTestApp({ googleVerifier: verifier }))
      .post('/api/auth/google')
      .set('Origin', 'https://sitio-ajeno.example')
      .send({ credential: CREDENTIAL });
    expect(res.status).toBe(403);
    expect(verifier).not.toHaveBeenCalled();
  });

  it.each([
    [{ name: null, email: 'pepe@gmail.com' }, 'pepe'],
    [{ name: '  ', email: 'jo@gmail.com' }, 'jo'],
    [{ name: 'X', email: 'a@gmail.com' }, 'Jugador'],
  ])('sin nombre útil en Google usa la parte local del correo o "Jugador" (%j)', async (identity, expected) => {
    const res = await postGoogle(createTestApp({ googleVerifier: fakeVerifier(identity) }));
    expect(res.body.data.user.nombre).toBe(expected);
  });
});
