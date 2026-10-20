/**
 * Bootstrap de src/index.ts: carga env, crea la app y escucha en el puerto.
 * Se usa jest.doMock (no hoisteado) para poder requerir el entry sin
 * efectos laterales reales (sin bind de puerto, sin leer process.env).
 */
describe('src/index (bootstrap)', () => {
  afterEach(() => {
    jest.resetModules();
    jest.dontMock('../src/app');
    jest.dontMock('../src/config/env');
  });

  it('carga el entorno, crea la app y escucha en el puerto configurado', () => {
    const mockListen = jest.fn((_port: number, cb?: () => void) => cb?.());
    const appMock = { listen: mockListen };
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);

    jest.doMock('../src/app', () => ({ createApp: jest.fn(() => appMock) }));
    jest.doMock('../src/config/env', () => ({
      loadEnv: jest.fn(() => ({
        PORT: 4321,
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/fenix_dev',
        JWT_SECRET: 'x'.repeat(32),
      })),
    }));

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const entry = require('../src/index');
    expect(entry).toEqual({});

    expect(mockListen).toHaveBeenCalledTimes(1);
    expect(mockListen).toHaveBeenCalledWith(4321, expect.any(Function));
    expect(logSpy).toHaveBeenCalledWith('Fénix API escuchando en http://localhost:4321');

    logSpy.mockRestore();
  });
});
