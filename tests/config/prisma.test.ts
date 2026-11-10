/**
 * Smoke test del singleton REAL de PrismaClient (el mock global está en
 * tests/helpers/prismaMock.setup.ts; jest.requireActual lo atraviesa).
 * No se conecta a la BD: solo verifica que el singleton se instancia
 * y expone $disconnect.
 */
describe('src/config/prisma (singleton real)', () => {
  const real = (): typeof import('../../src/config/prisma') => {
    process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/fenix_test';
    return jest.requireActual<typeof import('../../src/config/prisma')>('../../src/config/prisma');
  };

  it('instancia un PrismaClient con $disconnect', () => {
    expect(real().prisma).toBeDefined();
    expect(typeof real().prisma.$disconnect).toBe('function');
  });

  // SCRUM-109 AC-1: pool explícito (sin la espera infinita del default de pg-pool).
  it('el pool del adapter tiene max, connectionTimeoutMillis e idleTimeoutMillis explícitos', () => {
    expect(real().PG_POOL_OPTIONS).toEqual({ max: 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000 });
    expect(Object.isFrozen(real().PG_POOL_OPTIONS)).toBe(true);
  });

  it('pgAdapterConfig mantiene connectionString y agrega las opciones del pool', () => {
    expect(real().pgAdapterConfig('postgresql://u@h:5432/db')).toEqual({
      connectionString: 'postgresql://u@h:5432/db',
      max: 10,
      connectionTimeoutMillis: 5000,
      idleTimeoutMillis: 10000,
    });
  });

  it('el singleton le pasa esa config al adapter', () => {
    jest.isolateModules(() => {
      const ctor = jest.fn();
      jest.doMock('@prisma/adapter-pg', () => ({ PrismaPg: ctor }));
      jest.doMock('@prisma/client', () => ({ PrismaClient: jest.fn() }));
      process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/fenix_test';
      jest.requireActual('../../src/config/prisma');
      expect(ctor).toHaveBeenCalledWith({
        connectionString: 'postgresql://user:pass@localhost:5432/fenix_test',
        max: 10,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 10000,
      });
    });
    jest.dontMock('@prisma/adapter-pg');
    jest.dontMock('@prisma/client');
  });
});

// SCRUM-109 AC-5: CLI, cliente y adapter en la MISMA versión exacta (un `npm install` no los desalinea).
describe('package.json: versiones de prisma/@prisma/*', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const pkg = require('../../package.json') as { dependencies: Record<string, string>; devDependencies?: Record<string, string> };
  const all = { ...pkg.dependencies, ...(pkg.devDependencies ?? {}) };
  const prismaDeps = Object.entries(all).filter(([name]) => name === 'prisma' || name.startsWith('@prisma/'));

  it('incluye prisma, @prisma/client y @prisma/adapter-pg', () => {
    expect(prismaDeps.map(([name]) => name).sort()).toEqual(['@prisma/adapter-pg', '@prisma/client', 'prisma']);
  });

  it('todas en versión exacta (sin rangos) e iguales entre sí', () => {
    for (const [, version] of prismaDeps) {
      expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    }
    expect(new Set(prismaDeps.map(([, version]) => version)).size).toBe(1);
  });
});
