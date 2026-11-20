import { prisma } from '../../../src/config/prisma';
import { signAccessToken } from '../../../src/modules/auth/jwt';
import { createApp } from '../../../src/app';
import { assertSafeTestDatabaseUrl, testDatabaseUrl } from './safety';

export { prisma };

export const INTEGRATION_JWT_SECRET = 'integration-jwt-secret-scrum-39-con-mas-de-32-caracteres';

const url = testDatabaseUrl();

/**
 * `describe` real si hay TEST_DATABASE_URL; si no, `describe.skip` con un
 * aviso EXPLÍCITO (los tests figuran como skipped, nunca como verdes).
 */
export function describeIntegration(name: string, fn: () => void): void {
  if (!url) {
    console.warn(
      `[integration] TEST_DATABASE_URL no definida: se SALTEA "${name}". ` +
        'Definila (base fenix_test) para correr los tests contra Postgres real.',
    );
    describe.skip(`${name} [SKIPPED: TEST_DATABASE_URL no definida]`, fn);
    return;
  }
  describe(name, fn);
}

export function createIntegrationApp(): ReturnType<typeof createApp> {
  return createApp({ jwtSecret: INTEGRATION_JWT_SECRET, corsOrigins: ['http://localhost:5173'] });
}

export function bearerFor(user: { id: string; email: string }): string {
  return `Bearer ${signAccessToken({ userId: user.id, email: user.email }, INTEGRATION_JWT_SECRET)}`;
}

/**
 * Vacía las tablas de dominio. Re-valida el guard ANTES del TRUNCATE (defensa
 * en profundidad: además del setupEnv) y verifica contra el servidor que la
 * base conectada sea efectivamente `fenix_test`.
 */
export async function resetDatabase(): Promise<void> {
  if (!url) {
    throw new Error('[integration] resetDatabase sin TEST_DATABASE_URL');
  }
  assertSafeTestDatabaseUrl(url);
  const rows = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
  if (rows[0]?.db !== 'fenix_test') {
    throw new Error(`[integration] ABORTADO: conectado a "${rows[0]?.db}", no a fenix_test`);
  }
  await prisma.$executeRawUnsafe(
    // SCRUM-45: "comunas" es catálogo (lo carga la migración) y NO se trunca.
    'TRUNCATE TABLE "post_cheers", "post_comments", "posts", "user_comunas", "team_comunas", "match_teams", "matches", "venues", "TeamMember", "Team", "users" RESTART IDENTITY CASCADE',
  );
}

export interface IntUser {
  id: string;
  email: string;
}

export async function createUser(email: string): Promise<IntUser> {
  const user = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', nombre: email } });
  return { id: user.id, email: user.email };
}

export interface IntWorld {
  proposer: IntUser;
  rivalCaptain: IntUser;
  rivalPlayer: IntUser;
  outsider: IntUser;
  venueId: string;
  proposerTeamId: string;
  rivalTeamId: string;
}

/** U capitán de A · R capitán de B · J jugador de B · cancha de fútbol. */
export async function seedWorld(): Promise<IntWorld> {
  const proposer = await createUser('u@int.fenix.test');
  const rivalCaptain = await createUser('r@int.fenix.test');
  const rivalPlayer = await createUser('j@int.fenix.test');
  const outsider = await createUser('x@int.fenix.test');
  const venue = await prisma.venue.create({
    data: { name: 'Cancha Int', sports: ['futbol'], address: 'Calle 1', city: 'Córdoba', ownerId: outsider.id },
  });
  const teamA = await prisma.team.create({ data: { name: 'A', sport: 'futbol' } });
  const teamB = await prisma.team.create({ data: { name: 'B', sport: 'futbol' } });
  await prisma.teamMember.createMany({
    data: [
      { teamId: teamA.id, userId: proposer.id, role: 'capitan' },
      { teamId: teamB.id, userId: rivalCaptain.id, role: 'capitan' },
      { teamId: teamB.id, userId: rivalPlayer.id, role: 'jugador' },
    ],
  });
  return {
    proposer,
    rivalCaptain,
    rivalPlayer,
    outsider,
    venueId: venue.id,
    proposerTeamId: teamA.id,
    rivalTeamId: teamB.id,
  };
}

/**
 * SCRUM-18: la exclusion constraint `matches_venue_no_overlap` impide dos
 * CONFIRMADOS solapados en la misma cancha. Para que los tests que no fijan
 * `startAt` no choquen entre sí al confirmar, cada `insertMatch` sin fecha
 * explícita recibe su propio bloque de 1 h (separados 2 h, desde 2032-01-01, una
 * fecha que ningún test usa de forma explícita).
 */
const DEFAULT_SLOT_BASE_MS = Date.parse('2032-01-01T12:00:00.000Z');
let defaultSlotSeq = 0;
function nextDefaultSlot(): Date {
  const slot = new Date(DEFAULT_SLOT_BASE_MS + defaultSlotSeq * 2 * 3600_000);
  defaultSlotSeq += 1;
  return slot;
}

/** Inserta un partido con lados (o legado si `legacy`) directo en la base. */
export async function insertMatch(
  world: IntWorld,
  options: {
    status?: string;
    startAt?: Date;
    endAt?: Date;
    venueId?: string;
    rivalTeamId?: string;
    legacy?: boolean;
  } = {},
): Promise<string> {
  const startAt = options.startAt ?? nextDefaultSlot();
  const match = await prisma.match.create({
    data: {
      sport: 'futbol',
      venueId: options.venueId ?? world.venueId,
      startAt,
      endAt: options.endAt ?? new Date(startAt.getTime() + 3600_000),
      status: options.status ?? 'propuesto',
      ownerId: world.proposer.id,
    },
  });
  await prisma.matchTeam.createMany({
    data: [
      { matchId: match.id, teamId: world.proposerTeamId, side: options.legacy ? null : 'proponente' },
      {
        matchId: match.id,
        teamId: options.rivalTeamId ?? world.rivalTeamId,
        side: options.legacy ? null : 'rival',
      },
    ],
  });
  return match.id;
}

export async function statusOf(matchId: string): Promise<string | undefined> {
  const row = await prisma.match.findUnique({ where: { id: matchId }, select: { status: true } });
  return row?.status;
}
