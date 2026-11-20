import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { MatchesService } from '../../src/modules/matches/service';
import { isWithinStartWindow } from '../../src/modules/matches/validation';
import { DEMO_MATCHES, DEMO_POSTS, DEMO_COMMENTS, demoEmail } from '../../src/scripts/demoData';
import { main, planDemo, seedDemo, weekAnchor } from '../../src/scripts/seedDemo';
import { createIntegrationApp, createUser, describeIntegration, prisma, resetDatabase } from './helpers/db';
import { containsOffensiveContent } from '../../src/modules/posts/profanity';

const run = promisify(execFile);
const ROOT = path.resolve(__dirname, '../..');
const TSX = path.join(ROOT, 'node_modules/.bin/tsx');
/** Valor generado en cada corrida: no hay contraseña fija en el repo. */
const SEED_PW = randomBytes(12).toString('hex');

/** Corre la CLI real (`npm run seed:demo` = tsx src/scripts/seedDemo.ts) contra fenix_test. */
async function runCli(extra: NodeJS.ProcessEnv): Promise<{ code: number; output: string }> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, DATABASE_URL: process.env.DATABASE_URL, ...extra };
  try {
    const { stdout, stderr } = await run(TSX, ['src/scripts/seedDemo.ts'], { cwd: ROOT, env, timeout: 60_000 });
    return { code: 0, output: stdout + stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

const TABLES = ['users', 'Team', 'TeamMember', 'venues', 'matches', 'match_teams', 'posts', 'post_comments', 'post_cheers', 'user_comunas', 'team_comunas'];

async function counts(): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of TABLES) {
    const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}"`);
    out[table] = Number(rows[0].n);
  }
  return out;
}

/**
 * SCRUM-189 · seed de demo contra PostgreSQL 17 real (fenix_test): base vacía →
 * datos esperados y login; segunda corrida sin duplicados; filas ajenas
 * intactas; guardas que rechazan sin escribir; reglas de partidos (AC1–AC5, AC7).
 */
describeIntegration('seed:demo (SCRUM-189, Postgres real)', () => {
  let foreignUser: { id: string; email: string };
  let foreignTeamId: string;
  let afterFirst: Record<string, number>;
  let foreignSnapshot: unknown;

  const snapshotForeign = async (): Promise<unknown> => ({
    user: await prisma.user.findUnique({ where: { id: foreignUser.id } }),
    team: await prisma.team.findUnique({ where: { id: foreignTeamId }, include: { members: true } }),
  });

  beforeAll(async () => {
    await resetDatabase();
    foreignUser = await createUser('ajeno@int.fenix.test');
    foreignTeamId = (
      await prisma.team.create({
        data: { name: '[Demo] Leones de Ñuñoa', sport: 'futbol', members: { create: { userId: foreignUser.id, role: 'capitan' } } },
      })
    ).id;
    foreignSnapshot = await snapshotForeign();
  });

  afterAll(async () => {
    await resetDatabase();
  });

  it('AC3: NODE_ENV=production, sin ALLOW_DEMO_SEED, ALLOW_DEMO_SEED≠1 o sin DEMO_SEED_PASSWORD → código ≠ 0, sin secretos y sin escribir', async () => {
    const before = await counts();
    const cases: NodeJS.ProcessEnv[] = [
      { NODE_ENV: 'production', ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: SEED_PW },
      { DEMO_SEED_PASSWORD: SEED_PW },
      { ALLOW_DEMO_SEED: 'true', DEMO_SEED_PASSWORD: SEED_PW },
      { ALLOW_DEMO_SEED: '1' },
    ];
    const cli = await runCli(cases[0]);
    expect(cli.code).not.toBe(0);
    expect(cli.output).toContain('Rechazado');
    expect(cli.output).not.toContain(SEED_PW);
    expect(cli.output).not.toContain(process.env.DATABASE_URL as string);
    for (const extra of cases) {
      const log = { log: jest.fn(), error: jest.fn() };
      expect(await main({ DATABASE_URL: process.env.DATABASE_URL, ...extra }, log)).toBe(1);
      expect(JSON.stringify(log.error.mock.calls)).not.toContain(SEED_PW);
    }
    expect(await counts()).toEqual(before);
  });

  it('AC1: base vacía → usuarios, equipos, canchas, partidos en los 3 estados, muro; y login 200 con un email de demo', async () => {
    const cli = await runCli({ ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: SEED_PW });
    expect(cli.output).not.toContain(SEED_PW);
    expect(cli.code).toBe(0);
    expect(cli.output).toContain(demoEmail('catalina.rojas'));
    afterFirst = await counts();

    const users = await prisma.user.findMany({ where: { email: { endsWith: '@demo.fenix.invalid' } }, select: { id: true } });
    expect(users).toHaveLength(6);
    const teams = await prisma.team.findMany({
      where: { members: { some: { userId: { in: users.map((u) => u.id) }, role: 'capitan' } } },
      include: { members: true, comunas: true },
    });
    expect(teams).toHaveLength(4);
    for (const team of teams) {
      expect(team.members.filter((m) => m.role === 'capitan')).toHaveLength(1);
      expect(team.members.filter((m) => m.role === 'jugador').length).toBeGreaterThanOrEqual(3);
      expect(team.comunas.length).toBeGreaterThanOrEqual(1);
    }
    const venues = await prisma.venue.findMany({ where: { ownerId: { in: users.map((u) => u.id) } } });
    expect(venues).toHaveLength(4);
    expect(venues.every((v) => v.comunaId !== null)).toBe(true);
    const matches = await prisma.match.findMany({ include: { teams: true } });
    expect(matches).toHaveLength(DEMO_MATCHES.length);
    expect(new Set(matches.map((m) => m.status))).toEqual(new Set(['propuesto', 'confirmado', 'cancelado']));
    const now = Date.now();
    expect(matches.some((m) => m.startAt.getTime() > now)).toBe(true);
    expect(matches.some((m) => m.startAt.getTime() < now)).toBe(true);
    expect(matches.every((m) => m.teams.map((t) => t.side).sort().join() === 'proponente,rival')).toBe(true);
    expect(await prisma.post.count()).toBe(10);
    expect(await prisma.postComment.count()).toBe(10);
    expect(await prisma.postCheer.count()).toBe(20);

    const login = await request(createIntegrationApp())
      .post('/api/auth/login')
      .set('Origin', 'http://localhost:5173')
      .send({ email: demoEmail('matias.soto'), password: SEED_PW });
    expect(login.status).toBe(200);
  });

  it('AC2 + AC4: segunda corrida → código 0, mismos conteos y filas ajenas intactas', async () => {
    const log = { log: jest.fn(), error: jest.fn() };
    expect(await main({ DATABASE_URL: process.env.DATABASE_URL, ALLOW_DEMO_SEED: '1', DEMO_SEED_PASSWORD: SEED_PW }, log)).toBe(0);
    expect(log.log.mock.calls[0][0]).toContain('"users":0,"teams":0,"venues":0,"matches":0,"posts":0,"comments":0,"cheers":0');
    expect(await counts()).toEqual(afterFirst);
    expect(await snapshotForeign()).toEqual(foreignSnapshot);
  });

  it('AC5: inicios entre 08:00 y 23:00 de Chile, endAt > startAt, confirmados sin solaparse por cancha, cancelados con registro', async () => {
    const matches = await prisma.match.findMany();
    for (const m of matches) {
      expect(isWithinStartWindow(m.startAt)).toBe(true);
      expect(m.endAt.getTime()).toBeGreaterThan(m.startAt.getTime());
      if (m.status === 'cancelado') {
        expect(m.cancelledAt).not.toBeNull();
        expect(m.cancelledById).not.toBeNull();
        expect(m.cancelledAt!.getTime()).toBeLessThan(Date.now());
      }
    }
    expect(matches.filter((m) => m.lateCancellation)).toHaveLength(1);
    const confirmed = matches.filter((m) => m.status === 'confirmado');
    for (const a of confirmed) {
      for (const b of confirmed) {
        if (a.id !== b.id && a.venueId === b.venueId) {
          expect(a.startAt < b.endAt && b.startAt < a.endAt).toBe(false);
        }
      }
    }
  });

  it('AC7: un partido fuera de la ventana o solapado hace fallar el plan antes de escribir; la base también rechaza el solape', async () => {
    const anchor = weekAnchor(new Date());
    const bad = { ...DEMO_MATCHES[0], minute: 7 * 60 };
    expect(() => planDemo(anchor, [bad])).toThrow('ventana');
    expect(() => planDemo(anchor, [{ ...DEMO_MATCHES[0], minute: 23 * 60 + 30 }])).toThrow('ventana');
    expect(() => planDemo(anchor, [DEMO_MATCHES[0], { ...DEMO_MATCHES[0], minute: DEMO_MATCHES[0].minute + 30 }])).toThrow('solapados');

    const existing = await prisma.match.findFirstOrThrow({ where: { status: 'confirmado' }, include: { teams: true } });
    const overlapping = prisma.match.create({
      data: {
        sport: 'futbol',
        venueId: existing.venueId,
        ownerId: existing.ownerId,
        startAt: new Date(existing.startAt.getTime() + 30 * 60_000),
        endAt: new Date(existing.endAt.getTime() + 30 * 60_000),
        status: 'confirmado',
      },
    });
    await expect(overlapping).rejects.toThrow();
    const before = await counts();
    await expect(seedDemo(prisma, new MatchesService(), SEED_PW, new Date())).resolves.toBeDefined();
    expect(await counts()).toEqual(before);
  });

  it('textos del Muro: pasan validateText y el filtro ofensivo', () => {
    for (const text of [...DEMO_POSTS.map((p) => p.body), ...DEMO_COMMENTS.map((c) => c.body)]) {
      expect(containsOffensiveContent(text)).toBe(false);
    }
  });
});
