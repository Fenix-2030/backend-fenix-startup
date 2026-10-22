/**
 * Guard de seguridad de los tests de integración: SOLO se permite operar
 * (y limpiar con TRUNCATE) sobre una base llamada EXACTAMENTE `fenix_test`.
 * Cualquier otra base (dev, prod, staging, una URL mal escrita) aborta.
 */
export const REQUIRED_TEST_DATABASE = 'fenix_test';

/** Variable de entorno de la URL de test (nunca DATABASE_URL directamente). */
export function testDatabaseUrl(): string | undefined {
  const raw = process.env.TEST_DATABASE_URL?.trim();
  return raw ? raw : undefined;
}

/** Lanza si la URL no es postgres o si el nombre de la base no es `fenix_test`. */
export function assertSafeTestDatabaseUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('[integration] TEST_DATABASE_URL inválida: no es una URL');
  }
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new Error(`[integration] TEST_DATABASE_URL debe ser postgresql:// (recibido ${parsed.protocol})`);
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  if (database !== REQUIRED_TEST_DATABASE) {
    throw new Error(
      `[integration] ABORTADO: la base de TEST_DATABASE_URL es "${database}" y solo se permite ` +
        `"${REQUIRED_TEST_DATABASE}" (los tests hacen TRUNCATE).`,
    );
  }
}
