import { prisma } from '../../../src/config/prisma';

/**
 * SCRUM-107: proceso HIJO que lanza tests/integration/tlsCa.int.test.ts.
 * `NODE_EXTRA_CA_CERTS` solo se lee al arrancar Node, por eso cada caso
 * (CA válida / sin CA / CA incorrecta) necesita un proceso nuevo. Usa el
 * cliente REAL de src/config/prisma.ts (el mismo que usa la app) y la
 * DATABASE_URL que le pasa el padre. Imprime una sola línea con el prefijo
 * TLS_PROBE_RESULT y un JSON { ok, rows?, error? }.
 */
async function main(): Promise<void> {
  try {
    const rows = await prisma.$queryRaw<{ ok: number; ssl: boolean }[]>`
      SELECT 1::int AS ok, ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()`;
    process.stdout.write(`TLS_PROBE_RESULT ${JSON.stringify({ ok: true, rows })}\n`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stdout.write(`TLS_PROBE_RESULT ${JSON.stringify({ ok: false, error: message })}\n`);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

void main();
