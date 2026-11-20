import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-233 contra PostgreSQL REAL: migración `match_message` (columna nullable
 * + CHECK de largo), partidos existentes en nulo, crear con y sin mensaje y
 * quién lo ve (capitanes sí, jugadores no).
 */
const CHECK_NAME = 'matches_message_check';

/** SQLSTATE de un error de Prisma 7 + adapter-pg (ORM `P2039` o raw `P2010`). */
function sqlState(err: unknown): string | undefined {
  const meta = (err as { meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } }).meta;
  return meta?.driverAdapterError?.cause?.originalCode ?? meta?.code;
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('se esperaba un error y no hubo');
}

/** Pasado mañana a las 22:00 UTC (18:00 o 19:00 en Chile): dentro de la ventana 08–23 y del horizonte. */
function nextSlot(): { startAt: string; endAt: string } {
  const start = new Date();
  start.setUTCDate(start.getUTCDate() + 2);
  start.setUTCHours(22, 0, 0, 0);
  return { startAt: start.toISOString(), endAt: new Date(start.getTime() + 60 * 60_000).toISOString() };
}

describeIntegration('Mensaje al capitán rival (SCRUM-233, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeEach(async () => {
    await resetDatabase();
    world = await seedWorld();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function propose(message?: unknown): request.Test {
    const body: Record<string, unknown> = {
      sport: 'futbol',
      venueId: world.venueId,
      proposerTeamId: world.proposerTeamId,
      rivalTeamId: world.rivalTeamId,
      ...nextSlot(),
    };
    if (message !== undefined) {
      body.message = message;
    }
    return request(app).post('/api/matches').set('Authorization', bearerFor(world.proposer)).send(body);
  }

  function detail(user: IntUser, matchId: string): request.Test {
    return request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(user));
  }

  describe('migración aditiva con CHECK', () => {
    it('la migración está registrada y aplicada', async () => {
      const rows = await prisma.$queryRaw<{ migration_name: string; finished_at: Date | null }[]>`
        SELECT migration_name, finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_match_message'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].finished_at).not.toBeNull();
    });

    it('la columna es nullable y sin default; existe el CHECK validado', async () => {
      const columns = await prisma.$queryRaw<{ data_type: string; is_nullable: string; column_default: string | null }[]>`
        SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'matches' AND column_name = 'message'`;
      expect(columns).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
      const checks = await prisma.$queryRaw<{ convalidated: boolean }[]>`
        SELECT convalidated FROM pg_constraint WHERE conname = ${CHECK_NAME}`;
      expect(checks).toEqual([{ convalidated: true }]);
    });

    it('un partido creado sin la columna queda en NULL', async () => {
      const matchId = await insertMatch(world);
      const row = await prisma.match.findUniqueOrThrow({ where: { id: matchId }, select: { message: true } });
      expect(row.message).toBeNull();
    });

    it('el CHECK rechaza un mensaje en blanco o de más de 280 caracteres (23514) y acepta 280', async () => {
      const matchId = await insertMatch(world);
      const set = (message: string): Promise<unknown> => prisma.match.update({ where: { id: matchId }, data: { message } });
      expect(sqlState(await captureError(() => set('   ')))).toBe('23514');
      expect(sqlState(await captureError(() => set('a'.repeat(281))))).toBe('23514');
      await expect(set('ñ'.repeat(280))).resolves.toBeDefined();
    });
  });

  describe('POST /api/matches', () => {
    it('sin message → 201 y la columna queda en NULL', async () => {
      const res = await propose();
      expect(res.status).toBe(201);
      expect(res.body.data.message).toBeNull();
      const row = await prisma.match.findUniqueOrThrow({ where: { id: res.body.data.id }, select: { message: true } });
      expect(row.message).toBeNull();
    });

    it('con message → se guarda en una línea; 280 emojis entran (se cuenta por carácter)', async () => {
      const res = await propose(' ¿Revancha del 3-3?\n Nosotros ponemos la cancha. ');
      expect(res.status).toBe(201);
      expect(res.body.data.message).toBe('¿Revancha del 3-3? Nosotros ponemos la cancha.');
      const row = await prisma.match.findUniqueOrThrow({ where: { id: res.body.data.id }, select: { message: true } });
      expect(row.message).toBe('¿Revancha del 3-3? Nosotros ponemos la cancha.');
    });

    it('281 caracteres → 400 y no se crea el partido', async () => {
      const res = await propose('a'.repeat(281));
      expect(res.status).toBe(400);
      expect(res.body.errors[0].field).toBe('message');
      expect(await prisma.match.count()).toBe(0);
    });

    it('ofensivo → 422 OFFENSIVE_CONTENT y no se crea el partido', async () => {
      const res = await propose('c t m');
      expect(res.status).toBe(422);
      expect(res.body.errors[0]).toMatchObject({ field: 'message', code: 'OFFENSIVE_CONTENT' });
      expect(await prisma.match.count()).toBe(0);
    });
  });

  describe('quién lo ve', () => {
    it('los dos capitanes sí; el jugador del rival recibe null (detalle y bandeja)', async () => {
      const created = await propose('😀'.repeat(280));
      expect(created.status).toBe(201);
      const matchId = created.body.data.id as string;
      const text = '😀'.repeat(280);

      expect((await detail(world.proposer, matchId)).body.data.message).toBe(text);
      expect((await detail(world.rivalCaptain, matchId)).body.data.message).toBe(text);
      expect((await detail(world.rivalPlayer, matchId)).body.data.message).toBeNull();

      const inbox = await request(app)
        .get('/api/matches?scope=received')
        .set('Authorization', bearerFor(world.rivalCaptain));
      expect(inbox.body.data.matches[0].message).toBe(text);
      const asPlayer = await request(app).get('/api/matches').set('Authorization', bearerFor(world.rivalPlayer));
      expect(asPlayer.body.data.matches[0].message).toBeNull();
    });
  });
});
