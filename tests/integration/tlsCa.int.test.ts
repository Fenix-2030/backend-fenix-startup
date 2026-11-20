import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertSafeTestDatabaseUrl, testDatabaseUrl } from './helpers/safety';

/**
 * SCRUM-107 (security): con Prisma 7 + @prisma/adapter-pg, `sslmode=require`
 * VALIDA la cadena del servidor contra el almacén de CA de Node. La CA privada
 * (RDS en prod) se agrega con NODE_EXTRA_CA_CERTS, que el Procfile fija al
 * arrancar el proceso `web`.
 *
 * Requiere, además de TEST_DATABASE_URL (base `fenix_test`), que ESE Postgres
 * tenga `ssl = on` con un certificado de servidor (CN/SAN = host de la URL)
 * firmado por la CA de prueba cuyo PEM indica TEST_TLS_CA_FILE. Sin esas
 * variables la suite se saltea con aviso visible. Cada caso arranca un proceso
 * hijo de Node (la variable solo se lee al inicio) que consulta con el cliente
 * real de src/config/prisma.ts. Solo hace SELECT: no escribe ni trunca.
 */
const repoRoot = resolve(__dirname, '..', '..');
const probe = join(__dirname, 'helpers', 'tlsProbe.ts');
const rdsBundle = join(repoRoot, 'certs', 'rds-global-bundle.pem');
const baseUrl = testDatabaseUrl();
const caFile = process.env.TEST_TLS_CA_FILE?.trim();

const CERT_ERROR = /self[- ]signed certificate|unable to verify|unable to get local issuer|certificate/i;

interface ProbeResult {
  ok: boolean;
  rows?: { ok: number; ssl: boolean }[];
  error?: string;
}

/** URL de test con `sslmode=require` (el mismo modo que DATABASE_URL en prod). */
function requireSslUrl(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.set('sslmode', 'require');
  return parsed.toString();
}

/**
 * Corre el probe con un almacén de confianza controlado: se quitan las
 * variables del entorno que agregan o cambian CA (NODE_EXTRA_CA_CERTS,
 * NODE_OPTIONS=--use-openssl-ca, SSL_CERT_FILE…) y se pone solo `extraCa`.
 */
function runProbe(databaseUrl: string, extraCa?: string): ProbeResult {
  const env: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: databaseUrl };
  for (const key of ['NODE_EXTRA_CA_CERTS', 'NODE_OPTIONS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
    delete env[key];
  }
  if (extraCa) env.NODE_EXTRA_CA_CERTS = extraCa;
  const out = spawnSync(process.execPath, ['--import', 'tsx', probe], {
    cwd: repoRoot,
    env,
    encoding: 'utf8',
    timeout: 45000,
  });
  const line = (out.stdout ?? '').split('\n').find((l) => l.startsWith('TLS_PROBE_RESULT '));
  if (!line) {
    throw new Error(`el probe no devolvió resultado (status ${out.status}): ${out.stderr?.slice(0, 500)}`);
  }
  return JSON.parse(line.slice('TLS_PROBE_RESULT '.length)) as ProbeResult;
}

const enabled = Boolean(baseUrl && caFile);
const describeTls = enabled ? describe : describe.skip;
if (!enabled) {
  console.warn(
    '[integration] SCRUM-107: TEST_DATABASE_URL y/o TEST_TLS_CA_FILE no definidas: se SALTEA la suite TLS ' +
      '(Postgres con ssl=on y certificado firmado por una CA de prueba). Ver docs/DEPLOY.md.',
  );
}

describeTls('Confianza en la CA privada de Postgres (SCRUM-107, Postgres real con TLS)', () => {
  let tlsUrl: string;
  let workDir: string;
  let wrongCa: string;

  beforeAll(() => {
    assertSafeTestDatabaseUrl(baseUrl as string);
    if (!existsSync(caFile as string)) throw new Error(`TEST_TLS_CA_FILE no existe: ${caFile}`);
    tlsUrl = requireSslUrl(baseUrl as string);
    // Otra CA de prueba, que NO firmó el certificado del servidor (AC-3).
    workDir = mkdtempSync(join(tmpdir(), 'fenix-scrum107-'));
    wrongCa = join(workDir, 'wrong-ca.crt');
    const gen = spawnSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-keyout', join(workDir, 'wrong-ca.key'), '-out', wrongCa,
        '-subj', '/CN=Fenix CA incorrecta SCRUM-107',
        '-addext', 'basicConstraints=critical,CA:TRUE'],
      { encoding: 'utf8' },
    );
    if (gen.status !== 0) throw new Error(`openssl no pudo generar la CA incorrecta: ${gen.stderr}`);
  });

  afterAll(() => {
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it('AC-1: con NODE_EXTRA_CA_CERTS = CA que firmó el servidor, SELECT 1 responde OK sobre TLS', () => {
    const res = runProbe(tlsUrl, caFile);
    expect(res.error).toBeUndefined();
    expect(res.ok).toBe(true);
    expect(res.rows).toEqual([{ ok: 1, ssl: true }]);
  });

  it('AC-2: sin NODE_EXTRA_CA_CERTS la consulta falla con error de certificado (reproduce el bug)', () => {
    const res = runProbe(tlsUrl);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(CERT_ERROR);
  });

  it('AC-3: con OTRA CA la consulta falla con error de certificado (fail-closed)', () => {
    const res = runProbe(tlsUrl, wrongCa);
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(CERT_ERROR);
  });

  (existsSync(rdsBundle) ? it : it.skip)(
    'AC-3: con el bundle de RDS (no firmó el servidor de prueba) también falla',
    () => {
      const res = runProbe(tlsUrl, rdsBundle);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(CERT_ERROR);
    },
  );
});
