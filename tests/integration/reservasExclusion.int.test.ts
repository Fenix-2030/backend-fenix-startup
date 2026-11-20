import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import request from 'supertest';
import { ApiError } from '../../src/utils/httpError';
import { isVenueOverlapError, mapPrismaError, VENUE_SLOT_TAKEN_MESSAGE } from '../../src/utils/prismaErrors';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  statusOf,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-18 (Reservas B, match-path): el partido toma la cancha al aceptarse y
 * la base GARANTIZA que no haya dos confirmados solapados en la misma cancha
 * (exclusion constraint `matches_venue_no_overlap`). Todo contra Postgres real.
 */
const SLOT_TAKEN_ON_ACCEPT = 'Ese horario ya lo tomó otro partido en esta cancha';
const NOT_PENDING = 'El partido ya no está pendiente de respuesta';
const EXPIRED = 'El partido ya no se puede responder porque su fecha pasó';
const CONSTRAINT = 'matches_venue_no_overlap';
const ITERATIONS = 20;

const HOUR = 3600_000;

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** SQLSTATE de un error real de Prisma 7 (adapter-pg) o, en su defecto, del mensaje. */
function sqlState(err: unknown): string | undefined {
  const e = err as {
    meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } };
    message?: string;
  };
  return (
    e.meta?.driverAdapterError?.cause?.originalCode ??
    e.meta?.code ??
    /Code: `?([0-9A-Z]{5})`?/.exec(e.message ?? '')?.[1]
  );
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('se esperaba un error y no hubo');
}

describeIntegration('Reservas B: exclusión de confirmados solapados (SCRUM-18, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  /** Segundo rival (equipo C) con su capitán: P2 va contra C. */
  let rival2Captain: IntUser;
  let rival2TeamId: string;
  /** Contador de días para que cada test use su propia franja (2031-03-xx). */
  let day = 0;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
    rival2Captain = await createUser('r2@int.fenix.test');
    const teamC = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
    await prisma.teamMember.create({ data: { teamId: teamC.id, userId: rival2Captain.id, role: 'capitan' } });
    rival2TeamId = teamC.id;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  /** Inicio del día de prueba siguiente (medianoche de Chile, -03:00). */
  function nextDay(): number {
    day += 1;
    return Date.parse('2031-03-01T00:00:00-03:00') + day * 24 * HOUR;
  }

  /** P1 (rival B) y P2 (rival C) en la misma cancha, con horarios dados en horas del día. */
  async function seedPair(
    p1: [number, number],
    p2: [number, number],
    opts: { venueId?: string } = {},
  ): Promise<{ p1: string; p2: string }> {
    const base = nextDay();
    const at = (h: number): Date => new Date(base + h * HOUR);
    const id1 = await insertMatch(world, { startAt: at(p1[0]), endAt: at(p1[1]) });
    const id2 = await insertMatch(world, {
      startAt: at(p2[0]),
      endAt: at(p2[1]),
      rivalTeamId: rival2TeamId,
      venueId: opts.venueId,
    });
    return { p1: id1, p2: id2 };
  }

  function respond(matchId: string, action: 'accept' | 'reject', user: IntUser): request.Test {
    return request(app).post(`/api/matches/${matchId}/${action}`).set('Authorization', bearerFor(user));
  }

  async function updatedAtOf(matchId: string): Promise<Date | undefined> {
    const row = await prisma.match.findUnique({ where: { id: matchId }, select: { updatedAt: true } });
    return row?.updatedAt;
  }

  it('la migración está aplicada: constraint EXCLUDE con GiST, rango [) y WHERE confirmado; btree_gist instalada', async () => {
    const rows = await prisma.$queryRaw<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname = 'matches_venue_no_overlap' AND conrelid = '"matches"'::regclass AND contype = 'x'`;
    expect(rows).toHaveLength(1);
    expect(rows[0].def).toBe(
      `EXCLUDE USING gist ("venueId" WITH =, tsrange("startAt", "endAt", '[)'::text) WITH &&) WHERE ((status = 'confirmado'::text))`,
    );
    const ext = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_extension WHERE extname = 'btree_gist'`;
    expect(Number(ext[0].n)).toBe(1);
  });

  it('AC-01: P1 19:00–20:30 aceptado → 200; P2 20:00–21:00 → 409 de horario, sigue propuesto y sin tocar updatedAt', async () => {
    const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
    const before = await updatedAtOf(p2);

    const first = await respond(p1, 'accept', world.rivalCaptain);
    expect(first.status).toBe(200);
    expect(first.body.data.status).toBe('confirmado');

    const second = await respond(p2, 'accept', rival2Captain);
    expect(second.status).toBe(409);
    expect(second.body).toEqual({ status: 'error', message: SLOT_TAKEN_ON_ACCEPT });
    expect(await statusOf(p2)).toBe('propuesto');
    expect(await updatedAtOf(p2)).toEqual(before);
  });

  it(`AC-02: aceptaciones simultáneas de P1 y P2 solapados (${ITERATIONS} iteraciones) → exactamente un 200 y un 409; 1 confirmado`, async () => {
    const wins = { p1: 0, p2: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
      const [r1, r2] = await Promise.all([
        respond(p1, 'accept', world.rivalCaptain),
        respond(p2, 'accept', rival2Captain),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);
      const loser = r1.status === 409 ? r1 : r2;
      expect(loser.body).toEqual({ status: 'error', message: SLOT_TAKEN_ON_ACCEPT });
      const confirmed = await prisma.match.count({ where: { id: { in: [p1, p2] }, status: 'confirmado' } });
      expect(confirmed).toBe(1);
      expect(await statusOf(r1.status === 200 ? p2 : p1)).toBe('propuesto');
      if (r1.status === 200) wins.p1 += 1;
      else wins.p2 += 1;
    }
    expect(wins.p1 + wins.p2).toBe(ITERATIONS);
    console.info(`[SCRUM-18 AC-02] gana P1: ${wins.p1} · gana P2: ${wins.p2}`);
  });

  it('AC-03: bloques contiguos 19:00–20:00 y 20:00–21:00 → los dos 200 y confirmados', async () => {
    const { p1, p2 } = await seedPair([19, 20], [20, 21]);
    expect((await respond(p1, 'accept', world.rivalCaptain)).status).toBe(200);
    expect((await respond(p2, 'accept', rival2Captain)).status).toBe(200);
    expect(await statusOf(p1)).toBe('confirmado');
    expect(await statusOf(p2)).toBe('confirmado');
  });

  it('el mismo horario en OTRA cancha no choca', async () => {
    const otherVenue = await prisma.venue.create({
      data: { name: 'Otra', sports: ['futbol'], address: 'Calle 2', city: 'Córdoba', ownerId: world.outsider.id },
    });
    const { p1, p2 } = await seedPair([19, 20], [19, 20], { venueId: otherVenue.id });
    expect((await respond(p1, 'accept', world.rivalCaptain)).status).toBe(200);
    expect((await respond(p2, 'accept', rival2Captain)).status).toBe(200);
  });

  it('AC-04: el owner cancela el confirmado → el otro propuesto de ese horario se acepta (200)', async () => {
    const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
    expect((await respond(p1, 'accept', world.rivalCaptain)).status).toBe(200);
    expect((await respond(p2, 'accept', rival2Captain)).status).toBe(409);

    const cancel = await request(app).delete(`/api/matches/${p1}`).set('Authorization', bearerFor(world.proposer));
    expect(cancel.status).toBe(204);

    const retry = await respond(p2, 'accept', rival2Captain);
    expect(retry.status).toBe(200);
    expect(await statusOf(p2)).toBe('confirmado');
  });

  it('reject sobre un horario tomado nunca choca (rechazado no ocupa) → 200', async () => {
    const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
    expect((await respond(p1, 'accept', world.rivalCaptain)).status).toBe(200);
    const rej = await respond(p2, 'reject', rival2Captain);
    expect(rej.status).toBe(200);
    expect(await statusOf(p2)).toBe('rechazado');
  });

  it('SCRUM-95 primero: un desafío vencido en un horario tomado → 409 "fecha pasó", no el de horario ni 500', async () => {
    const past = Date.now() - 48 * HOUR;
    await insertMatch(world, { status: 'confirmado', startAt: new Date(past), endAt: new Date(past + HOUR) });
    const expired = await insertMatch(world, {
      startAt: new Date(past),
      endAt: new Date(past + HOUR),
      rivalTeamId: rival2TeamId,
    });
    const res = await respond(expired, 'accept', rival2Captain);
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: EXPIRED });
    expect(await statusOf(expired)).toBe('propuesto');
  });

  it('AC-05: INSERT y UPDATE directos por SQL de un confirmado solapado → SQLSTATE 23P01', async () => {
    const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
    expect((await respond(p1, 'accept', world.rivalCaptain)).status).toBe(200);
    const p1Row = await prisma.match.findUniqueOrThrow({ where: { id: p1 } });

    const updateErr = await captureError(() =>
      prisma.$executeRaw`UPDATE "matches" SET "status" = 'confirmado' WHERE "id" = ${p2}`,
    );
    expect(sqlState(updateErr)).toBe('23P01');
    expect(String((updateErr as Error).message)).toContain(CONSTRAINT);

    const insertErr = await captureError(() =>
      prisma.$executeRaw`
        INSERT INTO "matches" ("id", "sport", "venueId", "startAt", "endAt", "status", "ownerId", "updatedAt")
        VALUES ('sql-directo-scrum18', 'futbol', ${p1Row.venueId}, ${p1Row.startAt}, ${p1Row.endAt}, 'confirmado', ${world.proposer.id}, now())`,
    );
    expect(sqlState(insertErr)).toBe('23P01');
    expect(await statusOf(p2)).toBe('propuesto');
    expect(await prisma.match.count({ where: { id: 'sql-directo-scrum18' } })).toBe(0);
  });

  describe('AC-07: isVenueOverlapError fija la forma REAL del error de Prisma 7', () => {
    it('violación real de la constraint en un updateMany dentro de una interactive transaction → true (P2039 + originalCode 23P01)', async () => {
      const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
      await prisma.match.update({ where: { id: p1 }, data: { status: 'confirmado' } });

      const err = await captureError(() =>
        prisma.$transaction(async (tx: Tx) => {
          await tx.match.updateMany({ where: { id: p2, status: 'propuesto' }, data: { status: 'confirmado' } });
        }),
      );
      expect(err).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
      expect((err as Prisma.PrismaClientKnownRequestError).code).toBe('P2039');
      expect(sqlState(err)).toBe('23P01');
      expect((err as Error).message).toContain(CONSTRAINT);
      // SCRUM-106: el nombre viaja en cause.originalMessage (no hay campo `constraint`).
      const cause = (err as { meta?: { driverAdapterError?: { cause?: Record<string, unknown> } } }).meta
        ?.driverAdapterError?.cause;
      expect(cause?.constraint).toBeUndefined();
      expect(cause?.originalMessage).toEqual(expect.stringContaining(`"${CONSTRAINT}"`));
      expect(isVenueOverlapError(err)).toBe(true);
      // SCRUM-106 AC-1: y el mapeo compartido da el 409 del contrato.
      const mapped = mapPrismaError(err);
      expect(mapped).toBeInstanceOf(ApiError);
      expect(mapped?.status).toBe(409);
      expect(mapped?.message).toBe(VENUE_SLOT_TAKEN_MESSAGE);
      expect(await statusOf(p2)).toBe('propuesto'); // rollback automático
    });

    it('SCRUM-106 AC-1: violación real vía $executeRaw (P2010 + 23P01 + nombre) → true y 409', async () => {
      const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
      await prisma.match.update({ where: { id: p1 }, data: { status: 'confirmado' } });
      const err = await captureError(() =>
        prisma.$executeRaw`UPDATE "matches" SET "status" = 'confirmado' WHERE "id" = ${p2}`,
      );
      expect((err as { code?: string }).code).toBe('P2010');
      expect(sqlState(err)).toBe('23P01');
      expect(isVenueOverlapError(err)).toBe(true);
      expect(mapPrismaError(err)?.status).toBe(409);
      expect(await statusOf(p2)).toBe('propuesto');
    });

    it('violación real fuera de transacción (create del ORM) → true', async () => {
      const { p1 } = await seedPair([19, 20.5], [22, 23]);
      await prisma.match.update({ where: { id: p1 }, data: { status: 'confirmado' } });
      const p1Row = await prisma.match.findUniqueOrThrow({ where: { id: p1 } });
      const err = await captureError(() =>
        prisma.match.create({
          data: {
            sport: 'futbol',
            venueId: p1Row.venueId,
            startAt: p1Row.startAt,
            endAt: p1Row.endAt,
            status: 'confirmado',
            ownerId: world.proposer.id,
          },
        }),
      );
      expect(isVenueOverlapError(err)).toBe(true);
    });

    it('SCRUM-106 AC-2: otra constraint EXCLUDE (tabla auxiliar, $executeRaw) → 23P01 real pero false y sin 409', async () => {
      await prisma.$executeRawUnsafe('DROP TABLE IF EXISTS "scrum106_aux_excl"');
      await prisma.$executeRawUnsafe(
        `CREATE TABLE "scrum106_aux_excl" ("k" int, "r" int4range,
           CONSTRAINT "scrum106_aux_no_overlap" EXCLUDE USING gist ("k" WITH =, "r" WITH &&))`,
      );
      try {
        await prisma.$executeRawUnsafe(`INSERT INTO "scrum106_aux_excl" VALUES (1, int4range(1, 10))`);
        const err = await captureError(() =>
          prisma.$executeRawUnsafe(`INSERT INTO "scrum106_aux_excl" VALUES (1, int4range(5, 8))`),
        );
        expect(sqlState(err)).toBe('23P01');
        expect(isVenueOverlapError(err)).toBe(false);
        expect(mapPrismaError(err)).toBeNull();
      } finally {
        await prisma.$executeRawUnsafe('DROP TABLE IF EXISTS "scrum106_aux_excl"');
      }
    });

    it('SCRUM-106 AC-2: otra constraint EXCLUDE sobre matches violada por el ORM (P2039 + 23P01) → false y sin 409', async () => {
      // Constraint temporal: un mismo dueño no puede tener dos partidos "propuesto" solapados.
      await prisma.$executeRawUnsafe('ALTER TABLE "matches" DROP CONSTRAINT IF EXISTS "scrum106_owner_no_overlap"');
      const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "matches" ADD CONSTRAINT "scrum106_owner_no_overlap"
           EXCLUDE USING gist ("ownerId" WITH =, tsrange("startAt", "endAt", '[)') WITH &&)
           WHERE ("status" = 'rechazado')`,
      );
      try {
        await prisma.match.update({ where: { id: p1 }, data: { status: 'rechazado' } });
        const err = await captureError(() =>
          prisma.$transaction(async (tx: Tx) => {
            await tx.match.updateMany({ where: { id: p2, status: 'propuesto' }, data: { status: 'rechazado' } });
          }),
        );
        expect((err as { code?: string }).code).toBe('P2039');
        expect(sqlState(err)).toBe('23P01');
        expect((err as Error).message).toContain('scrum106_owner_no_overlap');
        expect(isVenueOverlapError(err)).toBe(false);
        expect(mapPrismaError(err)?.status).not.toBe(409);
        expect(mapPrismaError(err)).toBeNull();
        expect(await statusOf(p2)).toBe('propuesto');
      } finally {
        await prisma.$executeRawUnsafe('ALTER TABLE "matches" DROP CONSTRAINT IF EXISTS "scrum106_owner_no_overlap"');
      }
    });

    it('P2002 real (PK compuesta de match_teams) → false', async () => {
      const { p1 } = await seedPair([19, 20], [21, 22]);
      const err = await captureError(() =>
        prisma.matchTeam.create({ data: { matchId: p1, teamId: world.rivalTeamId, side: 'proponente' } }),
      );
      expect((err as { code?: string }).code).toBe('P2002');
      expect(isVenueOverlapError(err)).toBe(false);
    });

    it('lock timeout real (55P03) → false', async () => {
      const { p1 } = await seedPair([19, 20], [21, 22]);
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = prisma.$transaction(
        async (tx: Tx) => {
          await tx.$queryRaw`SELECT "id" FROM "matches" WHERE "id" = ${p1} FOR UPDATE`;
          locked();
          await released;
        },
        { timeout: 10_000 },
      );
      await lockTaken;
      const err = await captureError(() =>
        prisma.$transaction(async (tx: Tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '100ms'`);
          await tx.match.updateMany({ where: { id: p1 }, data: { status: 'confirmado' } });
        }),
      );
      release();
      await holder;
      expect(sqlState(err)).toBe('55P03');
      expect(isVenueOverlapError(err)).toBe(false);
    });
  });

  describe('AC-08: matriz de permisos de accept con el horario en juego', () => {
    it('sin sesión 401 · no participante 404 · jugador 403 · owner 403 · capitán rival 200 · reintento 409 "no pendiente"', async () => {
      const { p1 } = await seedPair([19, 20.5], [22, 23]);
      const noSession = await request(app).post(`/api/matches/${p1}/accept`);
      expect(noSession.status).toBe(401);
      expect((await respond(p1, 'accept', world.outsider)).status).toBe(404);
      expect((await respond(p1, 'accept', world.rivalPlayer)).status).toBe(403);
      expect((await respond(p1, 'accept', world.proposer)).status).toBe(403);
      expect(await statusOf(p1)).toBe('propuesto');

      const ok = await respond(p1, 'accept', world.rivalCaptain);
      expect(ok.status).toBe(200);
      const updatedAt = await updatedAtOf(p1);

      const retry = await respond(p1, 'accept', world.rivalCaptain);
      expect(retry.status).toBe(409);
      expect(retry.body).toEqual({ status: 'error', message: NOT_PENDING });
      expect(await updatedAtOf(p1)).toEqual(updatedAt);
      expect(await prisma.match.count({ where: { id: p1, status: 'confirmado' } })).toBe(1);
    });

    it('con el horario tomado, la autorización va primero: no participante 404 · jugador 403 · owner 403 (nunca el 409 de horario)', async () => {
      const { p1, p2 } = await seedPair([19, 20.5], [20, 21]);
      expect((await respond(p1, 'accept', world.rivalCaptain)).status).toBe(200);
      expect((await respond(p2, 'accept', world.outsider)).status).toBe(404);
      expect((await respond(p2, 'accept', world.rivalCaptain)).status).toBe(404); // no participa de P2
      expect((await respond(p2, 'accept', world.proposer)).status).toBe(403);
      expect(await statusOf(p2)).toBe('propuesto');
    });
  });
});

/**
 * AC-06: el SQL REAL de la migración, ciclo DOWN → UP dentro de UNA transacción
 * sobre fenix_test que SIEMPRE se revierte (el DDL de Postgres es transaccional),
 * con datos sembrados. `migrate deploy` desde cero y la segunda pasada sin
 * cambios se verifican con la CLI (evidencia en el PR).
 */
describeIntegration('Migración matches_venue_no_overlap: pre-chequeo y ciclo DOWN → UP (SCRUM-18, AC-06)', () => {
  const ROLLBACK = new Error('rollback intencional del ciclo down/up');
  let world: IntWorld;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  /** UP = sentencias del cuerpo (respetando el bloque DO $$…$$); DOWN = las del encabezado. */
  function migrationSql(): { name: string; up: string[]; down: string[] } {
    const dir = join(__dirname, '..', '..', 'prisma', 'migrations');
    const name = readdirSync(dir).find((d) => d.endsWith('_matches_venue_no_overlap'));
    if (!name) throw new Error('migración matches_venue_no_overlap no encontrada');
    const sql = readFileSync(join(dir, name, 'migration.sql'), 'utf8');
    const body = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');
    const up: string[] = [];
    let current = '';
    for (const piece of body.split(';')) {
      current = current ? `${current};${piece}` : piece;
      // Dentro de un $$…$$ los ';' no separan sentencias.
      if ((current.match(/\$\$/g) ?? []).length % 2 === 0) {
        if (current.trim()) up.push(current.trim());
        current = '';
      }
    }
    const down = sql
      .split('\n')
      .map((line) => /^--\s+(ALTER TABLE .+);\s*$/.exec(line)?.[1])
      .filter((stmt): stmt is string => stmt !== undefined);
    return { name, up, down };
  }

  async function constraintCount(tx: Tx): Promise<number> {
    const rows = await tx.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM pg_constraint WHERE conname = 'matches_venue_no_overlap'`;
    return Number(rows[0].n);
  }

  async function seedConfirmed(tx: Tx, startIso: string, endIso: string): Promise<void> {
    await tx.match.create({
      data: {
        sport: 'futbol',
        venueId: world.venueId,
        startAt: new Date(startIso),
        endAt: new Date(endIso),
        status: 'confirmado',
        ownerId: world.proposer.id,
      },
    });
  }

  it('el SQL se parte en las sentencias esperadas y el DOWN documentado es el DROP CONSTRAINT', () => {
    const { up, down } = migrationSql();
    expect(up).toHaveLength(4);
    expect(up[0]).toBe(`SET LOCAL lock_timeout = '5s'`);
    expect(up[1]).toBe('CREATE EXTENSION IF NOT EXISTS btree_gist');
    expect(up[2]).toMatch(/^DO \$\$[\s\S]*END \$\$$/);
    expect(up[3]).toMatch(/^ALTER TABLE "matches" ADD CONSTRAINT "matches_venue_no_overlap"/);
    expect(down).toEqual(['ALTER TABLE "matches" DROP CONSTRAINT "matches_venue_no_overlap"']);
  });

  it('la migración quedó registrada y aplicada', async () => {
    const { name } = migrationSql();
    // Un intento fallido previo (p. ej. abortado por el pre-chequeo y resuelto
    // con `migrate resolve --rolled-back`) deja otra fila marcada rolled_back.
    const rows = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
      SELECT finished_at FROM "_prisma_migrations"
      WHERE migration_name = ${name} AND rolled_back_at IS NULL`;
    expect(rows).toHaveLength(1);
    expect(rows[0].finished_at).not.toBeNull();
  });

  it('DOWN quita la constraint; con dos confirmados solapados sembrados el UP aborta con el mensaje claro', async () => {
    const { up, down } = migrationSql();
    const err = await captureError(() =>
      prisma.$transaction(async (tx: Tx) => {
        for (const stmt of down) await tx.$executeRawUnsafe(stmt);
        expect(await constraintCount(tx)).toBe(0);
        await seedConfirmed(tx, '2031-05-01T19:00:00-03:00', '2031-05-01T20:30:00-03:00');
        await seedConfirmed(tx, '2031-05-01T20:00:00-03:00', '2031-05-01T21:00:00-03:00');
        for (const stmt of up) await tx.$executeRawUnsafe(stmt);
      }),
    );
    expect((err as Error).message).toContain('Hay partidos confirmados solapados: resolverlos antes de migrar');
    // Todo se revirtió: la constraint sigue y no quedaron filas sembradas.
    expect(await constraintCount(prisma as unknown as Tx)).toBe(1);
    expect(await prisma.match.count()).toBe(0);
  });

  it('un confirmado con endAt < startAt (tsrange no lo representa) también aborta con mensaje claro', async () => {
    const { up, down } = migrationSql();
    const err = await captureError(() =>
      prisma.$transaction(async (tx: Tx) => {
        for (const stmt of down) await tx.$executeRawUnsafe(stmt);
        await seedConfirmed(tx, '2031-05-03T21:00:00-03:00', '2031-05-03T20:00:00-03:00');
        for (const stmt of up) await tx.$executeRawUnsafe(stmt);
      }),
    );
    expect((err as Error).message).toContain('Hay partidos confirmados con endAt anterior a startAt');
    expect(await constraintCount(prisma as unknown as Tx)).toBe(1);
  });

  it('DOWN → UP sobre datos válidos (contiguos, otra cancha, cancelado solapado) recrea la constraint; todo se revierte', async () => {
    const { up, down } = migrationSql();
    const err = await captureError(() =>
      prisma.$transaction(async (tx: Tx) => {
        await seedConfirmed(tx, '2031-05-02T19:00:00-03:00', '2031-05-02T20:00:00-03:00');
        await seedConfirmed(tx, '2031-05-02T20:00:00-03:00', '2031-05-02T21:00:00-03:00');
        await tx.match.create({
          data: {
            sport: 'futbol',
            venueId: world.venueId,
            startAt: new Date('2031-05-02T19:00:00-03:00'),
            endAt: new Date('2031-05-02T20:00:00-03:00'),
            status: 'cancelado',
            ownerId: world.proposer.id,
          },
        });
        for (const stmt of down) await tx.$executeRawUnsafe(stmt);
        expect(await constraintCount(tx)).toBe(0);
        for (const stmt of up) await tx.$executeRawUnsafe(stmt);
        expect(await constraintCount(tx)).toBe(1);
        // UP otra vez con todo presente: el IF NOT EXISTS de la extensión no falla;
        // la constraint, en cambio, no se puede duplicar (por eso Prisma registra la migración).
        await tx.$executeRawUnsafe(up[1]);
        throw ROLLBACK;
      }),
    );
    expect(err).toBe(ROLLBACK);
    expect(await constraintCount(prisma as unknown as Tx)).toBe(1);
    expect(await prisma.match.count()).toBe(0);
  });
});
