import bcrypt from 'bcrypt';
import type { PrismaClient } from '@prisma/client';
import type { MatchesService } from '../modules/matches/service';
import { isWithinStartWindow, validateCreateMatch } from '../modules/matches/validation';
import { LATE_CANCELLATION_WINDOW_MS } from '../modules/matches/serialization';
import { containsOffensiveContent } from '../modules/posts/profanity';
import { COMMENT_BODY_MAX_LENGTH, POST_BODY_MAX_LENGTH, validateText } from '../modules/posts/validation';
import {
  addCalendarDays,
  santiagoCalendarDateOf,
  santiagoMinutesOfDay,
  startOfSantiagoDay,
  type CalendarDate,
} from '../utils/santiagoDate';
import {
  DEMO_COMMENTS,
  DEMO_MATCHES,
  DEMO_NAME_PREFIX,
  DEMO_POSTS,
  DEMO_TEAMS,
  DEMO_USERS,
  DEMO_VENUES,
  demoCheerers,
  demoEmail,
  type DemoMatch,
} from './demoData';

/**
 * SCRUM-189 · `npm run seed:demo`: datos de demo idempotentes para el entorno de
 * prueba (Render + Neon). La guarda se evalúa ANTES de abrir la conexión: el
 * cliente de Prisma y los servicios se cargan recién cuando la guarda pasa.
 * Nunca borra ni modifica filas que no creó (ver claves naturales en demoData.ts).
 * Los partidos se ubican en la semana en curso (lunes 00:00 de Chile como ancla):
 * correrlo de nuevo en la misma semana no crea nada; otra semana agrega los de esa.
 */

/** Mismo costo que src/modules/auth/service.ts (BCRYPT_COST). */
const DEMO_BCRYPT_COST = 12;
const PASSWORD_MIN_BYTES = 8;
const PASSWORD_MAX_BYTES = 72;

export type GuardResult = { ok: true; password: string } | { ok: false; reason: string };

/** Mensajes sin valores: nunca se imprime una variable de entorno. */
export function checkSeedGuard(env: NodeJS.ProcessEnv): GuardResult {
  if (env.NODE_ENV === 'production') {
    return { ok: false, reason: 'seed:demo no corre con NODE_ENV=production' };
  }
  if (env.ALLOW_DEMO_SEED !== '1') {
    return { ok: false, reason: 'seed:demo requiere ALLOW_DEMO_SEED=1' };
  }
  const password = env.DEMO_SEED_PASSWORD ?? '';
  const bytes = Buffer.byteLength(password, 'utf8');
  if (bytes < PASSWORD_MIN_BYTES || bytes > PASSWORD_MAX_BYTES) {
    return { ok: false, reason: 'DEMO_SEED_PASSWORD es obligatoria (entre 8 y 72 bytes)' };
  }
  if (!env.DATABASE_URL) {
    return { ok: false, reason: 'DATABASE_URL es obligatoria' };
  }
  return { ok: true, password };
}

/** Lunes de la semana (Chile) del instante dado. */
export function weekAnchor(now: Date): CalendarDate {
  const today = santiagoCalendarDateOf(now);
  const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
  return addCalendarDays(today, -((weekday + 6) % 7));
}

/** Instante del minuto `minute` del día `day` (relativo al ancla) en hora de Chile. */
export function santiagoInstant(anchor: CalendarDate, day: number, minute: number): Date {
  const start = startOfSantiagoDay(addCalendarDays(anchor, day));
  return new Date(start.getTime() + (minute - santiagoMinutesOfDay(start)) * 60_000);
}

export interface PlannedMatch extends DemoMatch {
  startAt: Date;
  endAt: Date;
}

/**
 * Valida TODO el plan antes de escribir: ventana 08:00–23:00 y :00/:30
 * (isWithinStartWindow), confirmados sin solaparse por cancha, textos del muro
 * con validateText y sin contenido ofensivo. Lanza ante el primer problema.
 */
export function planDemo(anchor: CalendarDate, matches: readonly DemoMatch[] = DEMO_MATCHES): PlannedMatch[] {
  const planned = matches.map((m) => {
    const startAt = santiagoInstant(anchor, m.day, m.minute);
    const endAt = new Date(startAt.getTime() + m.durationMin * 60_000);
    if (santiagoMinutesOfDay(startAt) !== m.minute || m.minute % 30 !== 0 || !isWithinStartWindow(startAt)) {
      throw new Error(`Partido de demo fuera de la ventana 08:00-23:00 (día ${m.day}, minuto ${m.minute})`);
    }
    return { ...m, startAt, endAt };
  });
  const confirmed = planned.filter((m) => m.status === 'confirmado');
  confirmed.forEach((a, i) =>
    confirmed.slice(i + 1).forEach((b) => {
      if (a.venue === b.venue && a.startAt < b.endAt && b.startAt < a.endAt) {
        throw new Error(`Partidos de demo confirmados solapados en la cancha ${a.venue}`);
      }
    }),
  );
  const texts = [
    ...DEMO_POSTS.map((p) => ({ body: p.body, max: POST_BODY_MAX_LENGTH })),
    ...DEMO_COMMENTS.map((c) => ({ body: c.body, max: COMMENT_BODY_MAX_LENGTH })),
  ];
  for (const { body, max } of texts) {
    if (validateText(body, max, 'texto inválido').value !== body || containsOffensiveContent(body)) {
      throw new Error(`Texto de demo inválido: "${body.slice(0, 40)}"`);
    }
  }
  return planned;
}

export interface SeedSummary {
  created: Record<'users' | 'teams' | 'venues' | 'matches' | 'posts' | 'comments' | 'cheers', number>;
  emails: string[];
}

/** Siembra el plan. `matches` = servicio real (usa el singleton de Prisma, el mismo que `db`). */
export async function seedDemo(db: PrismaClient, matches: MatchesService, password: string, now: Date): Promise<SeedSummary> {
  const plan = planDemo(weekAnchor(now));
  const comunaIds = [...new Set([...DEMO_USERS.flatMap((u) => u.comunas), ...DEMO_VENUES.map((v) => v.comunaId)])];
  const found = await db.comuna.count({ where: { id: { in: comunaIds } } });
  if (found !== comunaIds.length) {
    throw new Error('Faltan comunas del catálogo: aplica las migraciones antes del seed');
  }
  const created: SeedSummary['created'] = { users: 0, teams: 0, venues: 0, matches: 0, posts: 0, comments: 0, cheers: 0 };

  const userId = new Map<string, string>();
  let passwordHash: string | null = null;
  for (const u of DEMO_USERS) {
    const email = demoEmail(u.key);
    let user = await db.user.findUnique({ where: { email }, select: { id: true } });
    if (!user) {
      passwordHash ??= await bcrypt.hash(password, DEMO_BCRYPT_COST);
      // update vacío: si otra corrida la creó entre medio, no se toca su hash.
      user = await db.user.upsert({ where: { email }, create: { email, nombre: u.nombre, passwordHash }, update: {}, select: { id: true } });
      created.users += 1;
    }
    userId.set(u.key, user.id);
    await db.userComuna.createMany({ data: u.comunas.map((comunaId) => ({ userId: user.id, comunaId })), skipDuplicates: true });
  }
  const uid = (key: string): string => userId.get(key) as string;

  const teamId = new Map<string, string>();
  for (const t of DEMO_TEAMS) {
    const name = DEMO_NAME_PREFIX + t.name;
    let team = await db.team.findFirst({
      where: { name, members: { some: { userId: uid(t.captain), role: 'capitan' } } },
      select: { id: true },
    });
    if (!team) {
      team = await db.team.create({
        data: { name, sport: t.sport, members: { create: { userId: uid(t.captain), role: 'capitan' } } },
        select: { id: true },
      });
      created.teams += 1;
    }
    const id = team.id;
    teamId.set(t.key, id);
    await db.teamMember.createMany({ data: t.players.map((p) => ({ teamId: id, userId: uid(p), role: 'jugador' })), skipDuplicates: true });
    await db.teamComuna.createMany({ data: t.comunas.map((comunaId) => ({ teamId: id, comunaId })), skipDuplicates: true });
  }
  const tid = (key: string): string => teamId.get(key) as string;
  const captainOf = (key: string): string => uid(DEMO_TEAMS.find((t) => t.key === key)?.captain as string);

  const venueId = new Map<string, string>();
  for (const v of DEMO_VENUES) {
    const name = DEMO_NAME_PREFIX + v.name;
    let venue = await db.venue.findFirst({ where: { name, ownerId: uid(v.owner) }, select: { id: true } });
    if (!venue) {
      venue = await db.venue.create({
        data: { name, sports: v.sports, address: v.address, city: 'Santiago', comunaId: v.comunaId, ownerId: uid(v.owner) },
        select: { id: true },
      });
      created.venues += 1;
    }
    venueId.set(v.key, venue.id);
  }

  for (const m of plan) {
    const owner = captainOf(m.proposer);
    const key = { venueId: venueId.get(m.venue) as string, startAt: m.startAt, ownerId: owner };
    let match = await db.match.findFirst({ where: key, select: { id: true, status: true } });
    if (!match) {
      created.matches += 1;
      match = m.status === 'cancelado' || m.startAt <= now ? await insertDirect(db, m, key, tid, captainOf) : await createByService(matches, m, key, tid, owner, now);
    }
    if (m.status === 'confirmado' && match.status === 'propuesto') {
      await matches.respond(captainOf(m.rival), match.id, 'accept');
    }
  }

  const postIds: string[] = [];
  for (const p of DEMO_POSTS) {
    const authorId = uid(p.author);
    let post = await db.post.findFirst({ where: { authorId, body: p.body }, select: { id: true } });
    if (!post) {
      const audience = p.audience.type === 'comuna' ? { comunaId: p.audience.comunaId } : { teamId: tid(p.audience.team) };
      post = await db.post.create({ data: { authorId, body: p.body, audienceType: p.audience.type, ...audience }, select: { id: true } });
      created.posts += 1;
    }
    postIds.push(post.id);
  }
  for (const c of DEMO_COMMENTS) {
    const where = { postId: postIds[c.post], authorId: uid(c.author), body: c.body };
    if (!(await db.postComment.findFirst({ where, select: { id: true } }))) {
      await db.postComment.create({ data: where });
      created.comments += 1;
    }
  }
  const cheers = postIds.flatMap((postId, i) => demoCheerers(i).map((key) => ({ postId, userId: uid(key) })));
  created.cheers = (await db.postCheer.createMany({ data: cheers, skipDuplicates: true })).count;

  return { created, emails: DEMO_USERS.map((u) => demoEmail(u.key)) };
}

type MatchKey = { venueId: string; startAt: Date; ownerId: string };

/** Pasados y cancelados: Prisma directo con las mismas reglas (ventana ya validada en planDemo). */
async function insertDirect(
  db: PrismaClient,
  m: PlannedMatch,
  key: MatchKey,
  tid: (k: string) => string,
  captainOf: (k: string) => string,
): Promise<{ id: string; status: string }> {
  const cancelledAt = m.cancel ? new Date(m.startAt.getTime() - m.cancel.hoursBefore * 3_600_000) : null;
  return db.match.create({
    data: {
      ...key,
      sport: 'futbol',
      endAt: m.endAt,
      status: m.status,
      cancelledAt,
      cancelledById: m.cancel ? captainOf(m.cancel.by === 'proposer' ? m.proposer : m.rival) : null,
      lateCancellation:
        m.cancel?.from === 'confirmado' && m.startAt.getTime() - (cancelledAt as Date).getTime() < LATE_CANCELLATION_WINDOW_MS,
      teams: { create: [{ teamId: tid(m.proposer), side: 'proponente' }, { teamId: tid(m.rival), side: 'rival' }] },
    },
    select: { id: true, status: true },
  });
}

/** Futuros: validación del POST /api/matches + servicio (ventana, horizonte, bloque, permisos). */
async function createByService(
  matches: MatchesService,
  m: PlannedMatch,
  key: MatchKey,
  tid: (k: string) => string,
  owner: string,
  now: Date,
): Promise<{ id: string; status: string }> {
  const body = {
    sport: 'futbol',
    venueId: key.venueId,
    startAt: m.startAt.toISOString(),
    endAt: m.endAt.toISOString(),
    proposerTeamId: tid(m.proposer),
    rivalTeamId: tid(m.rival),
  };
  const { value, errors } = validateCreateMatch(body, now);
  if (!value) {
    throw new Error(`Partido de demo rechazado por la validación: ${errors.map((e) => e.message).join('; ')}`);
  }
  const detail = await matches.create(value, owner);
  return { id: detail.id, status: detail.status };
}

export interface SeedDeps {
  db: PrismaClient;
  matches: MatchesService;
}

/* istanbul ignore next -- carga real (Prisma + servicio); cubierta por tests/integration/seedDemo.int.test.ts */
async function loadDeps(): Promise<SeedDeps> {
  const { prisma } = await import('../config/prisma');
  const { MatchesService } = await import('../modules/matches/service');
  return { db: prisma, matches: new MatchesService() };
}

type Logger = Pick<Console, 'log' | 'error'>;

/** Devuelve el código de salida. La guarda va primero: si falla, no se carga Prisma. */
export async function main(env: NodeJS.ProcessEnv = process.env, log: Logger = console, load: () => Promise<SeedDeps> = loadDeps): Promise<number> {
  const guard = checkSeedGuard(env);
  if (!guard.ok) {
    log.error(`[seed:demo] Rechazado: ${guard.reason}. No se escribió nada.`);
    return 1;
  }
  const deps = await load();
  try {
    const summary = await seedDemo(deps.db, deps.matches, guard.password, new Date());
    log.log(`[seed:demo] Listo. Filas nuevas: ${JSON.stringify(summary.created)}`);
    log.log(`[seed:demo] Usuarios de demo (contraseña = DEMO_SEED_PASSWORD): ${summary.emails.join(', ')}`);
    return 0;
  } catch (error) {
    log.error(`[seed:demo] Error: ${error instanceof Error ? error.message : 'desconocido'}`);
    return 1;
  } finally {
    await deps.db.$disconnect();
  }
}

/* istanbul ignore next -- punto de entrada de la CLI */
if (require.main === module) {
  void main().then((code) => {
    process.exitCode = code;
  });
}
