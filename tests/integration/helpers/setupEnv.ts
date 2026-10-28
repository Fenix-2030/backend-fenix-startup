import { assertSafeTestDatabaseUrl, testDatabaseUrl } from './safety';

/**
 * setupFiles de jest.integration.config.cjs: corre ANTES de importar la app.
 * - Con TEST_DATABASE_URL: valida el guard (`fenix_test` exacto; si no, lanza
 *   y la suite aborta) y apunta DATABASE_URL a esa base, que es la que lee el
 *   singleton real de src/config/prisma.
 * - Sin TEST_DATABASE_URL: neutraliza DATABASE_URL con una URL inalcanzable
 *   para que NINGUNA base real (p. ej. la de dev del .env) pueda tocarse; las
 *   suites se saltean con aviso (describeIntegration).
 */
const url = testDatabaseUrl();
if (url) {
  assertSafeTestDatabaseUrl(url);
  process.env.DATABASE_URL = url;
} else {
  process.env.DATABASE_URL = 'postgresql://integration-disabled@127.0.0.1:1/integration_disabled';
}
