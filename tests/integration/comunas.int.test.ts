import request from 'supertest';
import { comunasCatalog, comunasMigrationSql, COMUNAS_MIGRATION } from '../helpers/comunasCatalog';
import { INVALID_COMUNA_IDS_CASES } from '../helpers/comunasTestUtils';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  prisma,
  resetDatabase,
  type IntUser,
} from './helpers/db';
import { muroPostsMigration, venueComunaMigration } from './helpers/migrations';

/**
 * SCRUM-45 (SCRUM-41 · A) contra PostgreSQL 17 REAL:
 * - AC-A1: la migración crea las 3 tablas, carga exactamente 52 comunas, el
 *   INSERT es idempotente y el DOWN documentado revierte (ciclo DOWN → UP en
 *   una transacción que se revierte siempre, como migration.int.test.ts).
 * - AC-A3/A4: register con/sin comunas; 400 sin filas creadas.
 * - AC-A6: equipo copia las comunas del capitán / usa las enviadas / [].
 * - Reemplazos concurrentes: el resultado es el de UNA de las operaciones,
 *   nunca la unión.
 */
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

function migrationStatements(): { up: string[]; down: string[]; insert: string } {
  const sql = comunasMigrationSql();
  const up = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
  const down = sql
    .split('\n')
    .map((line) => /^--\s+(DROP TABLE .+);\s*$/.exec(line)?.[1])
    .filter((stmt): stmt is string => stmt !== undefined);
  const insert = up.find((stmt) => stmt.startsWith('INSERT INTO "comunas"'));
  if (!insert) throw new Error('INSERT del seed no encontrado');
  return { up, down, insert };
}

async function countRows(db: Tx | typeof prisma, table: string): Promise<number> {
  const rows = await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "${table}"`);
  return Number(rows[0].n);
}

async function tableExists(db: Tx | typeof prisma, table: string): Promise<boolean> {
  const rows = await db.$queryRaw<{ n: bigint }[]>`
    SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ${table}`;
  return Number(rows[0].n) === 1;
}

describeIntegration('Migración add_comunas (SCRUM-45, AC-A1, Postgres real)', () => {
  const ROLLBACK = new Error('rollback intencional del ciclo down/up');

  beforeAll(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  it('está registrada y aplicada; crea las 3 tablas', async () => {
    const rows = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
      SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = ${COMUNAS_MIGRATION}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].finished_at).not.toBeNull();
    for (const table of ['comunas', 'user_comunas', 'team_comunas']) {
      expect(await tableExists(prisma, table)).toBe(true);
    }
  });

  it('carga EXACTAMENTE las 52 comunas del seed (region RM)', async () => {
    const rows = await prisma.comuna.findMany({ orderBy: { id: 'asc' } });
    expect(rows).toHaveLength(52);
    expect(rows.map(({ id, nombre }) => ({ id, nombre }))).toEqual(
      comunasCatalog().sort((a, b) => (a.id < b.id ? -1 : 1)),
    );
    expect(new Set(rows.map((r) => r.region))).toEqual(new Set(['RM']));
  });

  it('re-ejecutar el INSERT del seed es idempotente (0 filas nuevas)', async () => {
    const { insert } = migrationStatements();
    const inserted = await prisma.$executeRawUnsafe(insert);
    expect(inserted).toBe(0);
    expect(await countRows(prisma, 'comunas')).toBe(52);
  });

  it('FKs: CASCADE desde users/Team, RESTRICT desde comunas', async () => {
    const fks = await prisma.$queryRaw<{ conname: string; confdeltype: string }[]>`
      SELECT conname, confdeltype::text AS confdeltype FROM pg_constraint
      WHERE contype = 'f' AND conrelid IN ('"user_comunas"'::regclass, '"team_comunas"'::regclass)
      ORDER BY conname`;
    expect(fks).toEqual([
      { conname: 'team_comunas_comunaId_fkey', confdeltype: 'r' },
      { conname: 'team_comunas_teamId_fkey', confdeltype: 'c' },
      { conname: 'user_comunas_comunaId_fkey', confdeltype: 'r' },
      { conname: 'user_comunas_userId_fkey', confdeltype: 'c' },
    ]);

    const user = await createUser('fk@int.fenix.test');
    await prisma.userComuna.create({ data: { userId: user.id, comunaId: 'nunoa' } });
    await expect(prisma.comuna.delete({ where: { id: 'nunoa' } })).rejects.toMatchObject({ code: 'P2003' });
    await prisma.user.delete({ where: { id: user.id } });
    expect(await countRows(prisma, 'user_comunas')).toBe(0);
    expect(await countRows(prisma, 'comunas')).toBe(52);
  });

  it('DOWN quita las 3 tablas; UP las recrea con 52 comunas; todo se revierte al final', async () => {
    const { up, down } = migrationStatements();
    expect(down).toEqual([
      'DROP TABLE IF EXISTS "team_comunas"',
      'DROP TABLE IF EXISTS "user_comunas"',
      'DROP TABLE IF EXISTS "comunas"',
    ]);
    const user = await createUser('cycle@int.fenix.test');
    await prisma.userComuna.create({ data: { userId: user.id, comunaId: 'macul' } });

    await expect(
      prisma.$transaction(
        async (tx) => {
          const [{ db }] = await tx.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
          expect(db).toBe('fenix_test');

          // DOWN en orden inverso: primero muro_posts (SCRUM-170) y venue_comuna
          // (SCRUM-47), que dependen de "comunas" por FK; al final se re-aplican sus UP.
          // SCRUM-195: "notifications" depende por FK de "posts" y "post_comments": su DOWN va primero
          // (encabezado de 20261116214549_notifications). No se re-aplica: la transacción hace rollback.
          await tx.$executeRawUnsafe('DROP TABLE "notifications"');
          const muro = muroPostsMigration();
          expect(muro.down).toEqual(['DROP TABLE "post_cheers"', 'DROP TABLE "post_comments"', 'DROP TABLE "posts"']);
          for (const stmt of muro.down) await tx.$executeRawUnsafe(stmt);
          const later = venueComunaMigration();
          for (const stmt of later.down) await tx.$executeRawUnsafe(stmt);
          for (const stmt of down) await tx.$executeRawUnsafe(stmt);
          for (const table of ['comunas', 'user_comunas', 'team_comunas']) {
            expect(await tableExists(tx, table)).toBe(false);
          }
          expect(await countRows(tx, 'users')).toBe(1); // el DOWN no toca tablas existentes

          for (const stmt of up) await tx.$executeRawUnsafe(stmt);
          expect(await countRows(tx, 'comunas')).toBe(52);
          expect(await countRows(tx, 'user_comunas')).toBe(0); // el DOWN pierde las elegidas
          for (const stmt of later.up) await tx.$executeRawUnsafe(stmt);
          for (const stmt of muro.up) await tx.$executeRawUnsafe(stmt);
          expect(await tableExists(tx, 'posts')).toBe(true);

          throw ROLLBACK;
        },
        { timeout: 30_000 },
      ),
    ).rejects.toBe(ROLLBACK);

    expect(await countRows(prisma, 'comunas')).toBe(52);
    expect(await prisma.userComuna.findMany({ select: { userId: true, comunaId: true } })).toEqual([
      { userId: user.id, comunaId: 'macul' },
    ]);
  });
});

describeIntegration('Comunas vía API (SCRUM-45, AC-A2/A3/A4/A6, Postgres real)', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  /** App nueva por request de register: el rate limiter (10/min) es por instancia. */
  function register(email: string, comunaIds?: unknown): request.Test {
    const body: Record<string, unknown> = { email, password: 'password123', nombre: 'Int Fénix' };
    if (comunaIds !== undefined) body.comunaIds = comunaIds;
    return request(createIntegrationApp()).post('/api/auth/register').send(body);
  }

  async function userComunaIds(userId: string): Promise<string[]> {
    const rows = await prisma.userComuna.findMany({ where: { userId }, orderBy: { comunaId: 'asc' } });
    return rows.map((row) => row.comunaId);
  }

  async function teamComunaIds(teamId: string): Promise<string[]> {
    const rows = await prisma.teamComuna.findMany({ where: { teamId }, orderBy: { comunaId: 'asc' } });
    return rows.map((row) => row.comunaId);
  }

  it('AC-A2: GET /api/comunas sin token → 200, 52 ordenadas, Cache-Control', async () => {
    const res = await request(createIntegrationApp()).get('/api/comunas');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=3600');
    const nombres = (res.body.data.comunas as { nombre: string }[]).map((c) => c.nombre);
    expect(nombres).toHaveLength(52);
    expect(nombres).toEqual([...nombres].sort((a, b) => a.localeCompare(b, 'es')));
  });

  it('AC-A3: register con 2 comunas → 201 y filas en user_comunas; sin comunaIds → []', async () => {
    const withComunas = await register('a@int.fenix.test', ['providencia', 'nunoa']);
    expect(withComunas.status).toBe(201);
    expect(withComunas.body.data.user.comunas).toEqual([
      { id: 'nunoa', nombre: 'Ñuñoa' },
      { id: 'providencia', nombre: 'Providencia' },
    ]);
    expect(await userComunaIds(withComunas.body.data.user.id)).toEqual(['nunoa', 'providencia']);

    const without = await register('b@int.fenix.test');
    expect(without.status).toBe(201);
    expect(without.body.data.user.comunas).toEqual([]);
    expect(await userComunaIds(without.body.data.user.id)).toEqual([]);
  });

  it.each(INVALID_COMUNA_IDS_CASES)('AC-A4: register con $name → 400 y NINGUNA fila creada', async ({ value, message }) => {
    const res = await register('c@int.fenix.test', value);
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'comunaIds', message }]);
    expect(await countRows(prisma, 'users')).toBe(0);
    expect(await countRows(prisma, 'user_comunas')).toBe(0);
  });

  it('AC-A4: crear equipo con una comuna inexistente → 400 sin equipo, miembros ni comunas', async () => {
    const captain = await createUser('cap@int.fenix.test');
    const res = await request(createIntegrationApp())
      .post('/api/teams')
      .set('Authorization', bearerFor(captain))
      .send({ name: 'X', sport: 'futbol', comunaIds: ['nunoa', 'atlantida'] });
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'comunaIds', message: 'Comuna inválida: atlantida' }]);
    expect(await countRows(prisma, 'Team')).toBe(0);
    expect(await countRows(prisma, 'TeamMember')).toBe(0);
    expect(await countRows(prisma, 'team_comunas')).toBe(0);
  });

  describe('AC-A6: comunas al crear equipo', () => {
    let captain: IntUser;
    const app = createIntegrationApp();

    beforeEach(async () => {
      captain = await createUser('capitan@int.fenix.test');
    });

    function createTeam(body: Record<string, unknown>): request.Test {
      return request(app).post('/api/teams').set('Authorization', bearerFor(captain)).send(body);
    }

    it('sin comunaIds → copia las del capitán', async () => {
      await prisma.userComuna.createMany({
        data: [
          { userId: captain.id, comunaId: 'macul' },
          { userId: captain.id, comunaId: 'la-reina' },
        ],
      });
      const res = await createTeam({ name: 'A', sport: 'futbol' });
      expect(res.status).toBe(201);
      expect(res.body.data.comunas).toEqual([
        { id: 'la-reina', nombre: 'La Reina' },
        { id: 'macul', nombre: 'Macul' },
      ]);
      expect(await teamComunaIds(res.body.data.id)).toEqual(['la-reina', 'macul']);
    });

    it('con comunaIds → usa esas', async () => {
      await prisma.userComuna.create({ data: { userId: captain.id, comunaId: 'macul' } });
      const res = await createTeam({ name: 'B', sport: 'futbol', comunaIds: ['santiago'] });
      expect(res.status).toBe(201);
      expect(await teamComunaIds(res.body.data.id)).toEqual(['santiago']);
    });

    it('capitán sin comunas → equipo con []', async () => {
      const res = await createTeam({ name: 'C', sport: 'futbol' });
      expect(res.status).toBe(201);
      expect(res.body.data.comunas).toEqual([]);
      expect(await teamComunaIds(res.body.data.id)).toEqual([]);
    });

    it('AC-A7/A8: el capitán reemplaza con PATCH y GET /teams las incluye', async () => {
      const created = await createTeam({ name: 'D', sport: 'futbol', comunaIds: ['macul', 'nunoa'] });
      const teamId = created.body.data.id as string;
      const patch = await request(app)
        .patch(`/api/teams/${teamId}`)
        .set('Authorization', bearerFor(captain))
        .send({ comunaIds: ['buin'] });
      expect(patch.status).toBe(200);
      expect(await teamComunaIds(teamId)).toEqual(['buin']);
      const list = await request(app).get('/api/teams').set('Authorization', bearerFor(captain));
      expect(list.body.data.teams[0].comunas).toEqual([{ id: 'buin', nombre: 'Buin' }]);
    });
  });

  it('PUT /users/me/comunas concurrentes: el resultado es UNO de los sets, nunca la unión', async () => {
    const user = await createUser('race@int.fenix.test');
    const app = createIntegrationApp();
    const sets = [
      ['macul', 'nunoa', 'santiago'],
      ['buin', 'paine', 'lampa'],
    ];
    for (let i = 0; i < 10; i += 1) {
      const results = await Promise.all(
        sets.map((comunaIds) =>
          request(app).put('/api/users/me/comunas').set('Authorization', bearerFor(user)).send({ comunaIds }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      const final = await userComunaIds(user.id);
      expect(sets.map((s) => [...s].sort())).toContainEqual(final);
    }
  });

  it('PATCH de comunas concurrentes sobre el mismo equipo: resultado de UNO, nunca la unión', async () => {
    const captain = await createUser('race-cap@int.fenix.test');
    const app = createIntegrationApp();
    const created = await request(app)
      .post('/api/teams')
      .set('Authorization', bearerFor(captain))
      .send({ name: 'R', sport: 'futbol' });
    const teamId = created.body.data.id as string;
    const sets = [
      ['macul', 'nunoa'],
      ['buin', 'paine'],
    ];
    for (let i = 0; i < 10; i += 1) {
      const results = await Promise.all(
        sets.map((comunaIds) =>
          request(app).patch(`/api/teams/${teamId}`).set('Authorization', bearerFor(captain)).send({ comunaIds }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([200, 200]);
      expect(sets.map((s) => [...s].sort())).toContainEqual(await teamComunaIds(teamId));
    }
  });
});
