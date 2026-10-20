/**
 * Registra el mock global de PrismaClient para TODA la suite (setupFiles).
 * Ningún test requiere Postgres real: el singleton real solo se ejercita
 * explícitamente con jest.unmock en tests/config/prisma.test.ts.
 */
jest.mock('../../src/config/prisma', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require('./prismaMock');
});
