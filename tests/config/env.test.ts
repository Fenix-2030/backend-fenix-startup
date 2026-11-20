import { loadEnv } from '../../src/config/env';

const VALID_JWT_SECRET = 'secreto-de-prueba-con-mas-de-32-caracteres!';
const validSource = {
  PORT: '4000',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/fenix_dev',
  JWT_SECRET: VALID_JWT_SECRET,
};
/** Producción válida: CORS_ORIGINS es obligatoria con NODE_ENV=production (SCRUM-52). */
const prodSource = { ...validSource, NODE_ENV: 'production', CORS_ORIGINS: 'https://fenix-frontend.herokuapp.com' };

describe('loadEnv', () => {
  it('en producción exige CORS_ORIGINS en vez de usar el default de desarrollo (SCRUM-52)', () => {
    const sinCors: Record<string, string> = { ...prodSource };
    delete sinCors.CORS_ORIGINS;
    expect(() => loadEnv(sinCors)).toThrow(/CORS_ORIGINS es obligatoria en producción/);
    expect(() => loadEnv({ ...sinCors, CORS_ORIGINS: '   ' })).toThrow(/CORS_ORIGINS es obligatoria en producción/);
    expect(loadEnv(prodSource).CORS_ORIGINS).toEqual(['https://fenix-frontend.herokuapp.com']);
  });

  it('GOOGLE_CLIENT_ID es opcional; si viene debe ser un client ID web de Google (SCRUM-14)', () => {
    expect(loadEnv(validSource).GOOGLE_CLIENT_ID).toBeNull();
    expect(loadEnv({ ...validSource, GOOGLE_CLIENT_ID: ' 123-abc.apps.googleusercontent.com ' }).GOOGLE_CLIENT_ID).toBe(
      '123-abc.apps.googleusercontent.com',
    );
    for (const bad of ['123-abc', 'https://accounts.google.com', '123.apps.googleusercontent.com.evil.com']) {
      expect(() => loadEnv({ ...validSource, GOOGLE_CLIENT_ID: bad })).toThrow(/GOOGLE_CLIENT_ID inválido/);
    }
  });

  it('fuera de producción CORS_ORIGINS sigue siendo opcional (default de desarrollo)', () => {
    expect(loadEnv({ ...validSource, NODE_ENV: 'test' }).CORS_ORIGINS).toEqual(['http://localhost:5173']);
  });

  it('devuelve las vars parseadas cuando el source es válido', () => {
    const env = loadEnv(validSource);
    expect(env).toEqual({
      PORT: 4000,
      DATABASE_URL: validSource.DATABASE_URL,
      JWT_SECRET: VALID_JWT_SECRET,
      NODE_ENV: 'development',
      CORS_ORIGINS: ['http://localhost:5173'],
      COOKIE_SECURE: false,
      TRUST_PROXY: 0,
      GOOGLE_CLIENT_ID: null,
      APP_BASE_URL: null,
    });
  });

  it('TRUST_PROXY: 1 por defecto en producción, 0 en desarrollo, y override explícito (SCRUM-26)', () => {
    expect(loadEnv(validSource).TRUST_PROXY).toBe(0);
    expect(loadEnv(prodSource).TRUST_PROXY).toBe(1);
    expect(loadEnv({ ...prodSource, TRUST_PROXY: '0' }).TRUST_PROXY).toBe(0);
    expect(loadEnv({ ...validSource, TRUST_PROXY: '2' }).TRUST_PROXY).toBe(2);
  });

  it.each(['true', '-1', '1.5', '11', 'loopback'])('TRUST_PROXY inválido lanza error: %s', (value) => {
    expect(() => loadEnv({ ...validSource, TRUST_PROXY: value })).toThrow(/TRUST_PROXY inválido/);
  });

  it('acepta el esquema postgres:// (alias de postgresql://)', () => {
    const env = loadEnv({
      ...validSource,
      DATABASE_URL: 'postgres://user:pass@localhost:5432/fenix_dev',
    });
    expect(env.DATABASE_URL).toBe('postgres://user:pass@localhost:5432/fenix_dev');
  });

  it('usa PORT=3000 por defecto cuando no se define', () => {
    const { DATABASE_URL, JWT_SECRET } = validSource;
    const env = loadEnv({ DATABASE_URL, JWT_SECRET });
    expect(env.PORT).toBe(3000);
  });

  it('hace trim de los valores', () => {
    const env = loadEnv({
      PORT: ' 4000 ',
      DATABASE_URL: ` ${validSource.DATABASE_URL} `,
      JWT_SECRET: ` ${VALID_JWT_SECRET} `,
    });
    expect(env.PORT).toBe(4000);
    expect(env.DATABASE_URL).toBe(validSource.DATABASE_URL);
    expect(env.JWT_SECRET).toBe(VALID_JWT_SECRET);
  });

  it.each(['abc', '0', '-1', '99999', '12.5'])('lanza error con PORT inválido: %s', (port) => {
    expect(() => loadEnv({ ...validSource, PORT: port })).toThrow(/PORT inválido/);
  });

  it.each([undefined, '', '   '])('lanza error si DATABASE_URL falta o es vacío: %s', (url) => {
    expect(() => loadEnv({ ...validSource, DATABASE_URL: url })).toThrow(
      'DATABASE_URL es obligatoria',
    );
  });

  it.each(['not-a-url', 'mysql://user:pass@host:3306/db', 'http://localhost:5432/db'])(
    'lanza error si DATABASE_URL no tiene formato postgres: %s',
    (url) => {
      expect(() => loadEnv({ ...validSource, DATABASE_URL: url })).toThrow('DATABASE_URL inválida');
    },
  );

  it.each([undefined, '', '   '])('lanza error si JWT_SECRET falta o es vacío: %s', (secret) => {
    expect(() => loadEnv({ ...validSource, JWT_SECRET: secret })).toThrow(
      'JWT_SECRET es obligatorio',
    );
  });

  it('lanza error si JWT_SECRET tiene menos de 32 caracteres', () => {
    expect(() => loadEnv({ ...validSource, JWT_SECRET: 'a'.repeat(31) })).toThrow(
      /al menos 32 caracteres/,
    );
  });

  it('NODE_ENV por defecto es "development"', () => {
    expect(loadEnv(validSource).NODE_ENV).toBe('development');
    expect(loadEnv(prodSource).NODE_ENV).toBe('production');
  });

  it('CORS_ORIGINS: parsea lista separada por coma, con trim y filtrando vacíos', () => {
    const env = loadEnv({
      ...validSource,
      CORS_ORIGINS: ' https://app.fenix.com, http://localhost:5173 ,',
    });
    expect(env.CORS_ORIGINS).toEqual(['https://app.fenix.com', 'http://localhost:5173']);
  });

  it.each(['ftp://x.com', 'localhost:5173', 'no-es-url'])(
    'CORS_ORIGINS inválida lanza error: %s',
    (origin) => {
      expect(() => loadEnv({ ...validSource, CORS_ORIGINS: origin })).toThrow(
        /CORS_ORIGINS inválida/,
      );
    },
  );

  it.each([
    ['https://App.Fenix.com', 'https://app.fenix.com'],
    ['https://app.fenix.com/', 'https://app.fenix.com'],
    ['https://app.fenix.com:443', 'https://app.fenix.com'],
    ['http://localhost:5173', 'http://localhost:5173'],
    ['https://fénix.cl', 'https://xn--fnix-bpa.cl'],
  ])('CORS_ORIGINS se normaliza al origin del navegador: %s → %s (review SCRUM-25 O2)', (raw, expected) => {
    expect(loadEnv({ ...validSource, CORS_ORIGINS: raw }).CORS_ORIGINS).toEqual([expected]);
  });

  it.each(['https://app.fenix.com/login', 'https://app.fenix.com?x=1', 'https://app.fenix.com#h', 'https://u:p@app.fenix.com'])(
    'CORS_ORIGINS con path/query/hash/credenciales lanza error: %s',
    (origin) => {
      expect(() => loadEnv({ ...validSource, CORS_ORIGINS: origin })).toThrow(/CORS_ORIGINS inválida/);
    },
  );

  it('COOKIE_SECURE: deriva de NODE_ENV=production y permite override explícito', () => {
    expect(loadEnv(validSource).COOKIE_SECURE).toBe(false);
    expect(loadEnv(prodSource).COOKIE_SECURE).toBe(true);
    expect(
      loadEnv({ ...prodSource, COOKIE_SECURE: 'false' }).COOKIE_SECURE,
    ).toBe(false);
    expect(
      loadEnv({ ...validSource, NODE_ENV: 'development', COOKIE_SECURE: 'true' }).COOKIE_SECURE,
    ).toBe(true);
  });

  it('COOKIE_SECURE con valor inválido lanza error', () => {
    expect(() => loadEnv({ ...validSource, COOKIE_SECURE: 'yes' })).toThrow(
      /COOKIE_SECURE inválido/,
    );
  });

  describe('SCRUM-193: APP_BASE_URL y CORS_ORIGINS sin orígenes', () => {
    it('APP_BASE_URL es opcional (null) y se normaliza al origin', () => {
      expect(loadEnv(validSource).APP_BASE_URL).toBeNull();
      expect(loadEnv({ ...validSource, APP_BASE_URL: '   ' }).APP_BASE_URL).toBeNull();
      expect(loadEnv({ ...validSource, APP_BASE_URL: ' https://App.Fenix.cl/ ' }).APP_BASE_URL).toBe('https://app.fenix.cl');
      expect(loadEnv({ ...validSource, APP_BASE_URL: 'http://localhost:5173' }).APP_BASE_URL).toBe('http://localhost:5173');
    });

    it.each(['app.fenix.cl', 'ftp://app.fenix.cl', 'javascript:alert(1)', 'https://app.fenix.cl/i', 'https://app.fenix.cl?x=1', 'https://u:p@app.fenix.cl'])(
      'APP_BASE_URL inválida lanza error: %s',
      (value) => {
        expect(() => loadEnv({ ...validSource, APP_BASE_URL: value })).toThrow(/APP_BASE_URL inválida/);
      },
    );

    it('en producción falla si CORS_ORIGINS no deja ningún origen tras el split (p. ej. ",")', () => {
      for (const value of [',', ' , ,']) {
        expect(() => loadEnv({ ...prodSource, CORS_ORIGINS: value })).toThrow(/CORS_ORIGINS es obligatoria en producción/);
      }
      // Fuera de producción no cambia: lista vacía, como antes.
      expect(loadEnv({ ...validSource, NODE_ENV: 'test', CORS_ORIGINS: ',' }).CORS_ORIGINS).toEqual([]);
    });
  });
});
