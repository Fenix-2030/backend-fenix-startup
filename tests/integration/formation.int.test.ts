import request from 'supertest';
import { bearerFor, createIntegrationApp, createUser, describeIntegration, prisma, resetDatabase, type IntUser } from './helpers/db';

/**
 * SCRUM-203 · Pizarra táctica contra PostgreSQL real: migración (CHECKs y FK en
 * cascada), SQL real de lectura y escritura (INSERT … ON CONFLICT), y que quien
 * deja el equipo pasa a cupo libre.
 */
describeIntegration('Formación del equipo (SCRUM-203, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let captain: IntUser;
  let player: IntUser;
  let outsider: IntUser;
  let teamId: string;

  function body(userIds: (string | null)[] = [], base = '2-2'): Record<string, unknown> {
    const xs = [6, 25, 25, 60, 60];
    return {
      format: 'f5',
      base,
      slots: xs.map((x, i) => ({ x, y: i === 0 ? 50 : i % 2 ? 30 : 70, userId: userIds[i] ?? null })),
    };
  }

  function put(user: IntUser, payload: unknown, team = teamId): request.Test {
    return request(app).put(`/api/teams/${team}/formation`).set('Authorization', bearerFor(user)).send(payload as object);
  }

  function get(user: IntUser, team = teamId): request.Test {
    return request(app).get(`/api/teams/${team}/formation`).set('Authorization', bearerFor(user));
  }

  async function sqlState(fn: () => Promise<unknown>): Promise<unknown> {
    try {
      await fn();
    } catch (err) {
      const meta = (err as { meta?: { driverAdapterError?: { cause?: { originalCode?: unknown } } } }).meta;
      return meta?.driverAdapterError?.cause?.originalCode ?? (err as { code?: unknown }).code;
    }
    return 'sin error';
  }

  beforeEach(async () => {
    await resetDatabase();
    app = createIntegrationApp();
    captain = await createUser('cap@int.fenix.test');
    player = await createUser('jug@int.fenix.test');
    outsider = await createUser('out@int.fenix.test');
    const team = await prisma.team.create({ data: { name: 'Halcones', sport: 'futbol', format: 'f5' } });
    teamId = team.id;
    await prisma.teamMember.createMany({
      data: [
        { teamId, userId: captain.id, role: 'capitan' },
        { teamId, userId: player.id, role: 'jugador' },
      ],
    });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  it('migración: CHECKs de formato, base por formato y largo de slots', async () => {
    const insert = (format: string, base: string, slots: string) =>
      sqlState(() =>
        prisma.$executeRawUnsafe(
          `INSERT INTO "team_formations" ("teamId","format","base","slots","updatedAt") VALUES ($1,$2,$3,$4::jsonb,now())`,
          teamId,
          format,
          base,
          slots,
        ),
      );
    const five = JSON.stringify(Array.from({ length: 5 }, () => ({ x: 1, y: 1, userId: null })));
    expect(await insert('f6', '2-2', five)).toBe('23514');
    expect(await insert('f5', '4-4-2', five)).toBe('23514');
    expect(await insert('f5', '2-2', '{}')).toBe('23514');
    expect(await insert('f5', '2-2', '[]')).toBe('23514');
    expect(await insert('f5', '2-2', five)).toBe('sin error');
  });

  it('guardar, leer, reemplazar y borrar el equipo (cascada)', async () => {
    expect((await get(player)).body.data).toBeNull();

    const first = await put(captain, body([captain.id, player.id]));
    expect(first.status).toBe(200);
    expect(first.body.data.slots[1]).toEqual({ index: 1, pos: 'DEF', x: 25, y: 30, userId: player.id });

    const second = await put(captain, body([null, captain.id], '2-1-1'));
    expect(second.status).toBe(200);
    const read = await get(player);
    expect(read.body.data.base).toBe('2-1-1');
    expect(read.body.data.slots.map((slot: { pos: string }) => slot.pos)).toEqual(['ARQ', 'DEF', 'DEF', 'MED', 'DEL']);
    expect(read.body.data.slots.map((slot: { userId: string | null }) => slot.userId)).toEqual([
      null,
      captain.id,
      null,
      null,
      null,
    ]);
    expect(await prisma.teamFormation.count()).toBe(1);

    await prisma.team.delete({ where: { id: teamId } });
    expect(await prisma.teamFormation.count()).toBe(0);
  });

  it('quien deja el equipo se lee como cupo libre', async () => {
    await put(captain, body([captain.id, player.id])).expect(200);
    await prisma.teamMember.delete({ where: { teamId_userId: { teamId, userId: player.id } } });
    const read = await get(captain);
    expect(read.body.data.slots[1].userId).toBeNull();
  });

  it('autorización: jugador 403, ajeno 404, no miembro en un cupo 422', async () => {
    expect((await put(player, body())).status).toBe(403);
    expect((await put(outsider, body())).status).toBe(404);
    expect((await get(outsider)).status).toBe(404);
    expect((await put(captain, body([captain.id, outsider.id]))).status).toBe(422);
    expect(await prisma.teamFormation.count()).toBe(0);
  });

  it('dos guardados concurrentes del capitán: queda uno entero, nunca 500', async () => {
    const [a, b] = await Promise.all([put(captain, body([captain.id])), put(captain, body([null, captain.id], '2-1-1'))]);
    expect([a.status, b.status]).toEqual([200, 200]);
    const read = await get(captain);
    expect(['2-2', '2-1-1']).toContain(read.body.data.base);
  });
});
