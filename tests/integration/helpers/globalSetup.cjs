/**
 * globalSetup de jest.integration.config.cjs: corre en el proceso padre, así
 * que su salida SIEMPRE se ve (Jest oculta la consola de suites salteadas).
 * Avisa en forma explícita cuando falta TEST_DATABASE_URL: las suites quedan
 * "skipped", nunca verdes en silencio. El guard de `fenix_test` vive en
 * setupEnv.ts / safety.ts y aborta antes de cualquier TRUNCATE.
 */
module.exports = async function globalSetup() {
  const url = (process.env.TEST_DATABASE_URL || '').trim();
  if (!url) {
    process.stderr.write(
      '\n[integration] AVISO: TEST_DATABASE_URL no definida → los tests de integración se SALTEAN.\n' +
        '[integration] Ej.: TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:5433/fenix_test npm run test:integration\n\n',
    );
  }
  // SCRUM-107: la suite TLS (tlsCa.int.test.ts) necesita además un Postgres con ssl=on y la CA de prueba.
  if (!(process.env.TEST_TLS_CA_FILE || '').trim()) {
    process.stderr.write(
      '[integration] AVISO: TEST_TLS_CA_FILE no definida → la suite TLS de SCRUM-107 se SALTEA (ver docs/DEPLOY.md).\n',
    );
  }
};
