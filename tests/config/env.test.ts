import { loadEnv } from '../../src/config/env';

const validSource = {
  PORT: '4000',
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/fenix_dev',
  JWT_SECRET: 'secreto-de-prueba',
};

describe('loadEnv', () => {
  it('devuelve las vars parseadas cuando el source es válido', () => {
    const env = loadEnv(validSource);
    expect(env).toEqual({
      PORT: 4000,
      DATABASE_URL: validSource.DATABASE_URL,
      JWT_SECRET: validSource.JWT_SECRET,
    });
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
      JWT_SECRET: ' secreto ',
    });
    expect(env.PORT).toBe(4000);
    expect(env.DATABASE_URL).toBe(validSource.DATABASE_URL);
    expect(env.JWT_SECRET).toBe('secreto');
  });

  it.each(['abc', '0', '-1', '99999', '12.5'])('lanza error con PORT inválido: %s', (port) => {
    expect(() => loadEnv({ ...validSource, PORT: port })).toThrow(/PORT inválido/);
  });

  it.each([undefined, '', '   '])('lanza error si DATABASE_URL falta o es vacío: %s', (url) => {
    expect(() => loadEnv({ ...validSource, DATABASE_URL: url })).toThrow(
      'DATABASE_URL es obligatoria',
    );
  });

  it.each([undefined, '', '   '])('lanza error si JWT_SECRET falta o es vacío: %s', (secret) => {
    expect(() => loadEnv({ ...validSource, JWT_SECRET: secret })).toThrow(
      'JWT_SECRET es obligatorio',
    );
  });
});
