/**
 * Bootstrap de src/index.ts: carga env, cablea createApp con la config
 * y escucha en el puerto. Se usa jest.doMock (no hoisteado) para poder
 * requerir el entry sin efectos laterales reales (sin bind de puerto).
 * El singleton de Prisma está mockeado a nivel suite (prismaMock.setup.ts).
 */
describe('src/index (bootstrap)', () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock('../src/app');
    jest.dontMock('../src/config/env');
  });

  it('carga el entorno, cablea createApp con la config derivada y escucha en el puerto', () => {
    const mockListen = jest.fn((_port: number, cb?: () => void) => cb?.());
    const appMock = { listen: mockListen };
    const mockCreateApp = jest.fn(() => appMock);
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    jest.doMock('../src/app', () => ({ createApp: mockCreateApp }));
    jest.doMock('../src/config/env', () => ({
      loadEnv: jest.fn(() => ({
        PORT: 4321,
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/fenix_dev',
        JWT_SECRET: 'x'.repeat(32),
        NODE_ENV: 'development',
        CORS_ORIGINS: ['http://localhost:5173'],
        COOKIE_SECURE: false,
      })),
    }));

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const entry = require('../src/index');
    expect(entry).toEqual({});

    expect(mockCreateApp).toHaveBeenCalledTimes(1);
    expect(mockCreateApp).toHaveBeenCalledWith({
      corsOrigins: ['http://localhost:5173'],
      cookieSecure: false,
      jwtSecret: 'x'.repeat(32),
      // SCRUM-14: sin GOOGLE_CLIENT_ID el login con Google queda desactivado.
      googleVerifier: null,
    });
    expect(mockListen).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledWith(4321, expect.any(Function));
    expect(logSpy).toHaveBeenCalledWith('Fénix API escuchando en http://localhost:4321');

    logSpy.mockRestore();
  });
});
