import { spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';

/**
 * SCRUM-107 (security): la app confía en la CA de RDS agregándola con
 * NODE_EXTRA_CA_CERTS desde el Procfile; NUNCA apagando la verificación TLS.
 * Chequeos estáticos (no se conectan a ninguna base): AC-4, AC-5 y AC-6.
 * Las pruebas contra Postgres con TLS real están en
 * tests/integration/tlsCa.int.test.ts (AC-1..3).
 */
const repoRoot = resolve(__dirname, '..', '..');
const BUNDLE_REL = 'certs/rds-global-bundle.pem';
const BUNDLE_IN_DYNO = `/app/${BUNDLE_REL}`;

// ---------------------------------------------------------------- AC-4

/** Formas de desactivar o debilitar la verificación TLS hacia Postgres. */
const TLS_BYPASS_PATTERNS: { name: string; re: RegExp }[] = [
  { name: 'rejectUnauthorized', re: /rejectUnauthorized/i },
  { name: 'no-verify', re: /no-verify/i },
  { name: 'uselibpqcompat', re: /uselibpqcompat/i },
  { name: 'sslaccept', re: /sslaccept/i },
  { name: 'NODE_TLS_REJECT_UNAUTHORIZED', re: /NODE_TLS_REJECT_UNAUTHORIZED/i },
  { name: 'sslmode débil', re: /sslmode\s*=\s*(disable|prefer|allow)\b/i },
];

const COMMENT_LINE = /^\s*(\/\/|\/\*|\*|#)/;
const PROHIBITS = /prohibid/i;

/**
 * Una mención solo se acepta si es una línea de documentación que la prohíbe:
 * en Markdown, cualquier línea que diga "prohibido/a"; en código y config,
 * solo una línea de COMENTARIO que diga "prohibido/a". Código ejecutable con
 * el término (aunque lleve un comentario al final) siempre es violación.
 */
function findTlsBypass(file: string, content: string): string[] {
  const isMarkdown = extname(file) === '.md';
  const violations: string[] = [];
  content.split(/\r?\n/).forEach((line, i) => {
    for (const { name, re } of TLS_BYPASS_PATTERNS) {
      if (!re.test(line)) continue;
      const allowed = PROHIBITS.test(line) && (isMarkdown || COMMENT_LINE.test(line));
      if (!allowed) violations.push(`${file}:${i + 1} usa "${name}": ${line.trim()}`);
    }
  });
  return violations;
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

/** Lo que se despliega o configura la conexión: src/, scripts/ y la config. */
function scannedFiles(): string[] {
  const roots = [join(repoRoot, 'src'), join(repoRoot, 'scripts')];
  const single = [
    'Procfile',
    'prisma.config.ts',
    'package.json',
    '.env.example',
    'render.yaml',
    'docs/DEPLOY.md',
    'docs/STAGING.md',
  ].map((f) => join(repoRoot, f));
  return [...roots.flatMap(walk), ...single.filter((f) => existsSync(f))];
}

describe('SCRUM-107 AC-4: nada desactiva la verificación TLS', () => {
  it('el escáner detecta cada forma prohibida en código (no es un chequeo vacío)', () => {
    const planted = [
      "new PrismaPg({ connectionString: url, ssl: { rejectUnauthorized: false } }); // prohibido",
      "const u = 'postgresql://h/db?sslmode=no-verify';",
      "const u = 'postgresql://h/db?uselibpqcompat=true&sslmode=require';",
      "const u = 'postgresql://h/db?sslaccept=accept_invalid_certs';",
      "process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';",
      "DATABASE_URL='postgresql://h/db?sslmode=prefer'",
      "DATABASE_URL='postgresql://h/db?sslmode=disable'",
      "DATABASE_URL='postgresql://h/db?sslmode=allow'",
    ];
    for (const line of planted) {
      expect(findTlsBypass('src/config/prisma.ts', line)).toHaveLength(1);
    }
    // .env.example: una línea que NO es comentario también es violación.
    expect(findTlsBypass('.env.example', 'DATABASE_URL=postgresql://h/db?sslmode=no-verify')).toHaveLength(1);
  });

  it('acepta solo documentación que lo prohíbe', () => {
    expect(findTlsBypass('docs/DEPLOY.md', '- Prohibido `rejectUnauthorized: false`')).toEqual([]);
    expect(findTlsBypass('.env.example', '# Prohibido: sslmode=no-verify')).toEqual([]);
    expect(findTlsBypass('src/x.ts', '// prohibido: rejectUnauthorized')).toEqual([]);
    expect(findTlsBypass('docs/DEPLOY.md', 'usa `sslmode=no-verify` para probar')).toHaveLength(1);
    expect(findTlsBypass('.env.example', '# usa sslmode=no-verify')).toHaveLength(1);
  });

  it('src/, scripts/, Procfile, prisma.config.ts, package.json, .env.example y docs de deploy están limpios', () => {
    const files = scannedFiles();
    expect(files.some((f) => f.endsWith(join('src', 'config', 'prisma.ts')))).toBe(true);
    const violations = files.flatMap((f) =>
      findTlsBypass(relative(repoRoot, f), readFileSync(f, 'utf8')),
    );
    expect(violations).toEqual([]);
  });
});

// ---------------------------------------------------------------- AC-5

describe('SCRUM-107 AC-5: bundle de CA de RDS en el repo', () => {
  const bundlePath = join(repoRoot, BUNDLE_REL);

  it(`${BUNDLE_REL} existe (ver certs/README.md para descargarlo y verificarlo)`, () => {
    expect(existsSync(bundlePath)).toBe(true);
  });

  it('solo contiene certificados X.509 de CA, sin claves privadas', () => {
    if (!existsSync(bundlePath)) {
      throw new Error(`falta ${BUNDLE_REL}: ver certs/README.md`);
    }
    const pem = readFileSync(bundlePath, 'utf8');
    expect(pem).not.toMatch(/PRIVATE KEY/);
    const blocks = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
    expect(blocks.length).toBeGreaterThanOrEqual(1);
    // Nada fuera de los bloques de certificado (salvo espacios en blanco).
    expect(pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g, '').trim()).toBe('');
    for (const block of blocks) {
      const cert = new X509Certificate(block);
      expect(cert.ca).toBe(true);
    }
  });
});

// ---------------------------------------------------------------- AC-6

describe('SCRUM-107 AC-6: Procfile fija NODE_EXTRA_CA_CERTS en el proceso web', () => {
  const procfile = readFileSync(join(repoRoot, 'Procfile'), 'utf8');
  const lines = procfile.split(/\r?\n/).filter((l) => l.trim() !== '');

  it('la línea web: define NODE_EXTRA_CA_CERTS con la ruta del bundle antes de node dist/index.js', () => {
    const web = lines.filter((l) => l.startsWith('web:'));
    expect(web).toEqual([`web: NODE_EXTRA_CA_CERTS=${BUNDLE_IN_DYNO} node dist/index.js`]);
  });

  it('la línea release: no cambia (prisma migrate deploy no valida la CA)', () => {
    expect(lines.filter((l) => l.startsWith('release:'))).toEqual([
      `release: node -e "require('./dist/config/env').loadEnv()" && npx prisma migrate deploy`,
    ]);
  });

  it('el bundle no lo excluyen .gitignore ni .slugignore (viaja en el slug)', () => {
    // git check-ignore: exit 0 = ignorado, 1 = NO ignorado, 128 = error (no es un repo).
    const res = spawnSync('git', ['check-ignore', '-q', '--no-index', BUNDLE_REL], { cwd: repoRoot });
    expect(res.status).toBe(1);
    const slugignore = join(repoRoot, '.slugignore');
    if (existsSync(slugignore)) {
      const patterns = readFileSync(slugignore, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));
      for (const p of patterns) {
        expect(p).not.toMatch(/certs|\.pem/);
      }
    }
  });
});
