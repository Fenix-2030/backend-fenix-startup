/**
 * Smoke test del singleton REAL de PrismaClient (el mock global está en
 * tests/helpers/prismaMock.setup.ts; jest.requireActual lo atraviesa).
 * No se conecta a la BD: solo verifica que el singleton se instancia
 * y expone $disconnect.
 */
describe('src/config/prisma (singleton real)', () => {
  it('instancia un PrismaClient con $disconnect', () => {
    process.env.DATABASE_URL ??= 'postgresql://user:pass@localhost:5432/fenix_test';
    const real = jest.requireActual<typeof import('../../src/config/prisma')>(
      '../../src/config/prisma',
    );
    expect(real.prisma).toBeDefined();
    expect(typeof real.prisma.$disconnect).toBe('function');
  });
});
