import { prisma } from '../../../src/config/prisma';

/**
 * SCRUM-101: setupFilesAfterEnv de jest.integration.config.cjs. Cada archivo de
 * test tiene su propio registro de módulos y por tanto su propio singleton
 * `prisma` (pool de pg). Si una suite olvida `prisma.$disconnect()` en su
 * `afterAll`, el pool deja un handle abierto y Jest avisa "did not exit one
 * second after the test run". Este hook lo cierra siempre (idempotente).
 */
afterAll(async () => {
  await prisma.$disconnect();
});
