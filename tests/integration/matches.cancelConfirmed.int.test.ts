import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import request from 'supertest';
import { clock } from '../../src/utils/clock';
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
 * SCRUM-19 (Reservas C, match-path + migration): ambos capitanes cancelan un
 * confirmado hasta la hora de inicio, el horario queda libre y se registra la
 * cancelación (tardía si faltan < 24 h). Todo contra Postgres real.
 *
 * El proceso corre en America/Santiago (la zona de los usuarios): las fechas se
 * guardan como timestamp(3) sin zona en UTC y las reglas comparan instantes
 * absolutos, así que el resultado no debe depender de la zona del proceso ni
 * de los cambios de horario de verano.
 */
const ORIGINAL_TZ = process.env.TZ;
process.env.TZ = 'America/Santiago';

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ITERATIONS = 20;
const STARTED = 'El partido ya empezó y no se puede cancelar';
const CAPTAINS_ONLY = 'Solo los capitanes pueden cancelar el partido';
const SLOT_TAKEN_ON_ACCEPT = 'Ese horario ya lo tomó otro partido en esta cancha';

interface CancelRow {
  status: string;
  cancelledAt: Date | null;
  cancelledById: string | null;
  lateCancellation: boolean;
}

async function cancelRow(matchId: string): Promise<CancelRow | null> {
  return prisma.match.findUnique({
    where: { id: matchId },
    select: { status: true, cancelledAt: true, cancelledById: true, lateCancellation: true },
  });
}

describeIntegration('Reservas C: cancelar un confirmado (SCRUM-19, Postgres real, TZ America/Santiago)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  let rival2Captain: IntUser;
  let rival2TeamId: string;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
    rival2Captain = await createUser('r2-scrum19@int.fenix.test');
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
    process.env.TZ = ORIGINAL_TZ;
  });

  function del(user: IntUser, matchId: string): request.Test {
    return request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearerFor(user));
  }

  function accept(user: IntUser, matchId: string): request.Test {
    return request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', bearerFor(user));
  }

  function detail(user: IntUser, matchId: string): request.Test {
    return request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(user));
  }

  it('el proceso corre de verdad en America/Santiago', () => {
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('America/Santiago');
    expect(new Date('2027-01-15T12:00:00.000Z').getTimezoneOffset()).toBe(180); // UTC-3 (verano)
    expect(new Date('2027-07-15T12:00:00.000Z').getTimezoneOffset()).toBe(240); // UTC-4 (invierno)
  });

  it('AC-05: cancelar un confirmado libera el horario: otro propuesto en esa franja se acepta (200)', async () => {
    const startAt = new Date('2031-05-10T22:00:00.000Z');
    const endAt = new Date(startAt.getTime() + HOUR);
    const first = await insertMatch(world, { status: 'confirmado', startAt, endAt });
    const second = await insertMatch(world, { startAt, endAt, rivalTeamId: rival2TeamId });

    // Control: con el confirmado vigente, la exclusion constraint impide aceptar.
    const blocked = await accept(rival2Captain, second);
    expect(blocked.status).toBe(409);
    expect(blocked.body.message).toBe(SLOT_TAKEN_ON_ACCEPT);

    expect((await del(world.rivalCaptain, first)).status).toBe(204);
    const accepted = await accept(rival2Captain, second);

    expect(accepted.status).toBe(200);
    expect(accepted.body.data.status).toBe('confirmado');
    expect(await statusOf(first)).toBe('cancelado');
  });

  it('AC-01 + registro: el capitán rival cancela; cancelledAt = now exacto (sin corrimiento de zona) y late=false', async () => {
    const now = new Date('2031-06-01T15:30:00.000Z');
    jest.spyOn(clock, 'now').mockReturnValue(now);
    const matchId = await insertMatch(world, { status: 'confirmado', startAt: new Date(now.getTime() + 3 * DAY) });

    expect((await del(world.rivalCaptain, matchId)).status).toBe(204);

    expect(await cancelRow(matchId)).toEqual({
      status: 'cancelado',
      cancelledAt: now,
      cancelledById: world.rivalCaptain.id,
      lateCancellation: false,
    });
    const get = await detail(world.proposer, matchId);
    expect(get.body.data.cancellation).toEqual({ byTeamSide: 'rival', at: '2031-06-01T15:30:00.000Z', late: false });
  });

  describe('límite de la hora de inicio con reloj congelado (Postgres evalúa startAt > now)', () => {
    // 21:00 hora de Santiago = 01:00Z del día siguiente (cruza el día en UTC).
    const START = new Date('2031-07-12T01:00:00.000Z');

    it.each([
      { who: 'owner', offset: 0 },
      { who: 'rivalCaptain', offset: 0 },
      { who: 'owner', offset: 1 },
    ] as const)('$who con now = startAt + $offset ms → 409 "ya empezó", fila intacta', async ({ who, offset }) => {
      const matchId = await insertMatch(world, { status: 'confirmado', startAt: START, venueId: await freshVenue() });
      jest.spyOn(clock, 'now').mockReturnValue(new Date(START.getTime() + offset));
      const user = who === 'owner' ? world.proposer : world.rivalCaptain;

      const res = await del(user, matchId);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: STARTED });
      expect(await cancelRow(matchId)).toEqual({
        status: 'confirmado',
        cancelledAt: null,
        cancelledById: null,
        lateCancellation: false,
      });
      expect((await detail(user, matchId)).body.data.viewer.canCancel).toBe(false);
    });

    it('1 ms antes del inicio → 204 y queda tardía', async () => {
      const matchId = await insertMatch(world, { status: 'confirmado', startAt: START, venueId: await freshVenue() });
      const now = new Date(START.getTime() - 1);
      jest.spyOn(clock, 'now').mockReturnValue(now);
      expect((await detail(world.rivalCaptain, matchId)).body.data.viewer.canCancel).toBe(true);

      expect((await del(world.rivalCaptain, matchId)).status).toBe(204);
      expect(await cancelRow(matchId)).toMatchObject({ status: 'cancelado', cancelledAt: now, lateCancellation: true });
    });

    it('el escritor usa el instante tomado DESPUÉS de los locks: si llega a startAt entre medio → 409', async () => {
      const matchId = await insertMatch(world, { status: 'confirmado', startAt: START, venueId: await freshVenue() });
      jest
        .spyOn(clock, 'now')
        .mockReturnValueOnce(new Date(START.getTime() - HOUR)) // pre-chequeo
        .mockReturnValueOnce(new Date(START.getTime() - HOUR)) // writeNow inicial
        .mockReturnValue(START); // tras el lock de la membresía

      const res = await del(world.rivalCaptain, matchId);

      expect(res.status).toBe(409);
      expect(res.body.message).toBe(STARTED);
      expect(await statusOf(matchId)).toBe('confirmado');
    });

    it('un cancelado cuyo startAt ya pasó responde 204 sin pisar el registro', async () => {
      const matchId = await insertMatch(world, { status: 'confirmado', startAt: START, venueId: await freshVenue() });
      const firstNow = new Date(START.getTime() - 2 * HOUR);
      jest.spyOn(clock, 'now').mockReturnValue(firstNow);
      expect((await del(world.proposer, matchId)).status).toBe(204);

      jest.spyOn(clock, 'now').mockReturnValue(new Date(START.getTime() + DAY));
      expect((await del(world.rivalCaptain, matchId)).status).toBe(204);
      expect((await del(world.proposer, matchId)).status).toBe(204);

      expect(await cancelRow(matchId)).toEqual({
        status: 'cancelado',
        cancelledAt: firstNow,
        cancelledById: world.proposer.id,
        lateCancellation: true,
      });
    });
  });

  it('AC-02 a través del fin del horario de verano de Santiago: "24 h" son 24 h reales, no de reloj de pared', async () => {
    // Chile vuelve a UTC-4 la noche del sábado 2027-04-03: entre now y startAt hay 25 h de reloj de pared.
    const startAt = new Date('2027-04-04T12:00:00.000Z');
    const exactly24h = new Date(startAt.getTime() - DAY);
    expect(exactly24h.getTimezoneOffset()).not.toBe(startAt.getTimezoneOffset());

    const onTime = await insertMatch(world, { status: 'confirmado', startAt, venueId: await freshVenue() });
    jest.spyOn(clock, 'now').mockReturnValue(exactly24h);
    expect((await del(world.proposer, onTime)).status).toBe(204);
    expect((await cancelRow(onTime))?.lateCancellation).toBe(false);

    const late = await insertMatch(world, { status: 'confirmado', startAt, venueId: await freshVenue() });
    jest.spyOn(clock, 'now').mockReturnValue(new Date(exactly24h.getTime() + 1));
    expect((await del(world.proposer, late)).status).toBe(204);
    expect((await cancelRow(late))?.lateCancellation).toBe(true);
  });

  it('acceso denegado: 401 sin sesión · 403 jugador del rival · 404 ajeno · 403 rival sobre propuesto; sin cambios', async () => {
    const confirmed = await insertMatch(world, { status: 'confirmado' });
    const proposed = await insertMatch(world);

    const anon = await request(app).delete(`/api/matches/${confirmed}`);
    const player = await del(world.rivalPlayer, confirmed);
    const outsider = await del(world.outsider, confirmed);
    const rivalOnProposed = await del(world.rivalCaptain, proposed);

    expect(anon.status).toBe(401);
    expect(player.status).toBe(403);
    expect(player.body.message).toBe(CAPTAINS_ONLY);
    expect(outsider.status).toBe(404);
    expect(rivalOnProposed.status).toBe(403);
    expect(await cancelRow(confirmed)).toMatchObject({ status: 'confirmado', cancelledById: null });
    expect(await cancelRow(proposed)).toMatchObject({ status: 'propuesto', cancelledById: null });
  });

  it('el capitán rival degradado (capitanía transferida) ya no puede cancelar → 403', async () => {
    const matchId = await insertMatch(world, { status: 'confirmado' });
    await prisma.teamMember.update({
      where: { teamId_userId: { teamId: world.rivalTeamId, userId: world.rivalCaptain.id } },
      data: { role: 'jugador' },
    });
    try {
      const res = await del(world.rivalCaptain, matchId);
      expect(res.status).toBe(403);
      expect(await statusOf(matchId)).toBe('confirmado');
    } finally {
      await prisma.teamMember.update({
        where: { teamId_userId: { teamId: world.rivalTeamId, userId: world.rivalCaptain.id } },
        data: { role: 'capitan' },
      });
    }
  });

  it(`AC-06: accept (rival) vs DELETE (owner) en paralelo, ${ITERATIONS} iteraciones → serial y flag tardío coherente`, async () => {
    const venueId = await freshVenue();
    const base = Date.now() + 2 * HOUR; // < 24 h: un confirmado cancelado es tardío
    const outcomes = { acceptFirst: 0, cancelFirst: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const startAt = new Date(base + i * 31 * 60_000);
      const matchId = await insertMatch(world, { startAt, endAt: new Date(startAt.getTime() + 30 * 60_000), venueId });

      const [acc, can] = await Promise.all([accept(world.rivalCaptain, matchId), del(world.proposer, matchId)]);
      const row = await cancelRow(matchId);

      expect(can.status).toBe(204);
      expect([200, 409]).toContain(acc.status);
      expect(row?.status).toBe('cancelado');
      expect(row?.cancelledById).toBe(world.proposer.id);
      // accept→cancel: se canceló un CONFIRMADO a < 24 h (tardío) · cancel→accept: un propuesto (nunca tardío).
      expect(row?.lateCancellation).toBe(acc.status === 200);
      if (acc.status === 200) outcomes.acceptFirst += 1;
      else outcomes.cancelFirst += 1;
    }
    expect(outcomes.acceptFirst + outcomes.cancelFirst).toBe(ITERATIONS);
  });

  it(`AC-06: owner y capitán rival cancelan el mismo confirmado en paralelo, ${ITERATIONS} iteraciones → ambos 204, un solo registro`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const matchId = await insertMatch(world, { status: 'confirmado' });

      const [owner, rival] = await Promise.all([del(world.proposer, matchId), del(world.rivalCaptain, matchId)]);
      const row = await cancelRow(matchId);

      expect(owner.status).toBe(204);
      expect(rival.status).toBe(204);
      expect(row?.status).toBe('cancelado');
      expect([world.proposer.id, world.rivalCaptain.id]).toContain(row?.cancelledById);
      const side = (await detail(world.proposer, matchId)).body.data.cancellation.byTeamSide;
      expect(side).toBe(row?.cancelledById === world.proposer.id ? 'proponente' : 'rival');
    }
  });

  it('el registro no se pisa: un segundo cancel (otro capitán) tras el primero no cambia cancelledAt/cancelledById', async () => {
    const matchId = await insertMatch(world, { status: 'confirmado' });
    expect((await del(world.rivalCaptain, matchId)).status).toBe(204);
    const first = await cancelRow(matchId);

    expect((await del(world.proposer, matchId)).status).toBe(204);
    expect(await cancelRow(matchId)).toEqual(first);
  });

  it('AC-08: cancelados legados (archivar equipo / owner pre-SCRUM-19) → cancellation null', async () => {
    const legacy = await insertMatch(world, { status: 'cancelado' });
    const get = await detail(world.proposer, legacy);
    expect(get.status).toBe(200);
    expect(get.body.data.cancellation).toBeNull();
    expect(await cancelRow(legacy)).toEqual({
      status: 'cancelado',
      cancelledAt: null,
      cancelledById: null,
      lateCancellation: false,
    });
  });

  let venueSeq = 0;
  async function freshVenue(): Promise<string> {
    venueSeq += 1;
    const venue = await prisma.venue.create({
      data: { name: `Cancha S19-${venueSeq}`, sports: ['futbol'], address: 'Calle 19', city: 'Santiago', ownerId: world.outsider.id },
    });
    return venue.id;
  }
});

describeIntegration('Migración match_cancellation: esquema y ciclo DOWN → UP (SCRUM-19, Postgres real)', () => {
  const ROLLBACK = new Error('rollback intencional del ciclo down/up');

  beforeAll(async () => {
    await resetDatabase();
    const world = await seedWorld();
    await insertMatch(world, { status: 'cancelado' });
    await insertMatch(world, { status: 'confirmado' });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function migrationSql(): { up: string[]; down: string[] } {
    const dir = join(__dirname, '..', '..', 'prisma', 'migrations');
    const name = readdirSync(dir).find((d) => d.endsWith('_match_cancellation'));
    if (!name) throw new Error('migración match_cancellation no encontrada');
    const sql = readFileSync(join(dir, name, 'migration.sql'), 'utf8');
    const up = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((stmt) => stmt.trim())
      .filter((stmt) => stmt.length > 0);
    const down = sql
      .split('\n')
      .map((line) => /^--\s+(ALTER TABLE .+);\s*$/.exec(line)?.[1])
      .filter((stmt): stmt is string => stmt !== undefined);
    return { up, down };
  }

  type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

  async function columns(tx: Tx | typeof prisma): Promise<Record<string, string>> {
    const rows = await tx.$queryRaw<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }[]>`
      SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'matches' AND column_name IN ('cancelledAt', 'cancelledById', 'lateCancellation')
      ORDER BY column_name`;
    return Object.fromEntries(
      rows.map((r) => [r.column_name, `${r.data_type}|${r.is_nullable}|${r.column_default ?? ''}`]),
    );
  }

  async function fk(tx: Tx | typeof prisma): Promise<string | null> {
    const rows = await tx.$queryRaw<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'matches_cancelledById_fkey'`;
    return rows[0]?.def ?? null;
  }

  it('columnas aditivas: dos nullable sin default y lateCancellation NOT NULL DEFAULT false; FK RESTRICT/CASCADE', async () => {
    expect(await columns(prisma)).toEqual({
      cancelledAt: 'timestamp without time zone|YES|',
      cancelledById: 'text|YES|',
      lateCancellation: 'boolean|NO|false',
    });
    expect(await fk(prisma)).toBe(
      'FOREIGN KEY ("cancelledById") REFERENCES users(id) ON UPDATE CASCADE ON DELETE RESTRICT',
    );
    // Filas previas: sin backfill, quedan NULL/false.
    const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
      SELECT count(*) AS n FROM "matches" WHERE "cancelledAt" IS NULL AND "cancelledById" IS NULL AND NOT "lateCancellation"`;
    expect(Number(n)).toBe(2);
  });

  it('DOWN quita columnas y FK sin perder filas; UP las restaura; todo se revierte al final', async () => {
    const { up, down } = migrationSql();
    expect(down).toEqual([
      'ALTER TABLE "matches" DROP CONSTRAINT "matches_cancelledById_fkey"',
      'ALTER TABLE "matches" DROP COLUMN "lateCancellation", DROP COLUMN "cancelledById", DROP COLUMN "cancelledAt"',
    ]);

    await expect(
      prisma.$transaction(
        async (tx) => {
          const [{ db }] = await tx.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
          expect(db).toBe('fenix_test');
          for (const stmt of down) await tx.$executeRawUnsafe(stmt);
          expect(await columns(tx)).toEqual({});
          expect(await fk(tx)).toBeNull();
          const [{ n }] = await tx.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "matches"`;
          expect(Number(n)).toBe(2);

          for (const stmt of up) await tx.$executeRawUnsafe(stmt);
          expect(Object.keys(await columns(tx))).toHaveLength(3);
          expect(await fk(tx)).not.toBeNull();
          throw ROLLBACK;
        },
        { timeout: 30_000 },
      ),
    ).rejects.toBe(ROLLBACK);

    expect(Object.keys(await columns(prisma))).toHaveLength(3);
  });
});
