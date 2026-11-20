/**
 * Tests de INTEGRACIÓN contra PostgreSQL real (SCRUM-39, match-path).
 * - Solo corre `tests/integration/**\/*.int.test.ts` y NO carga el mock de
 *   Prisma (tests/helpers/prismaMock.setup.ts): usa el PrismaClient real.
 * - Requiere `TEST_DATABASE_URL` apuntando a una base llamada EXACTAMENTE
 *   `fenix_test` (guard en tests/integration/helpers/setupEnv.ts); sin la
 *   variable, las suites se saltean con aviso explícito.
 * - `npm test` NO los incluye (testPathIgnorePatterns en jest.config.cjs).
 * Uso: TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5433/fenix_test npm run test:integration
 * @type {import('jest').Config}
 */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/tests/integration'],
  testMatch: ['<rootDir>/tests/integration/**/*.int.test.ts'],
  globalSetup: '<rootDir>/tests/integration/helpers/globalSetup.cjs',
  setupFiles: ['<rootDir>/tests/integration/helpers/setupEnv.ts'],
  // SCRUM-101: cierra el pool de Prisma al terminar cada archivo (evita handles abiertos).
  setupFilesAfterEnv: ['<rootDir>/tests/integration/helpers/closePrisma.ts'],
  collectCoverage: false,
  testTimeout: 60000,
  maxWorkers: 1,
};
