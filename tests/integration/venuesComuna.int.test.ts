import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  prisma,
  resetDatabase,
  type IntUser,
} from './helpers/db';
import { venueComunaMigration } from './helpers/migrations';
import { COMUNA_REQUIRED_ERROR } from '../../src/modules/venues/validation';

/**
 * SCRUM-47 (SCRUM-41 · C) contra PostgreSQL 17 REAL:
 * - AC-C1: la migración venue_comuna está aplicada (columna TEXT NULL, índice,
 *   FK RESTRICT/CASCADE) y aplica sobre canchas existentes, que quedan en
 *   NULL; ciclo DOWN → UP con el SQL real en una transacción que se revierte.
 * - AC-C2: POST sin comunaId → 400 sin fila; con comuna → 201.
 * - AC-C3: forTeamId ordena primero las canchas de las comunas del equipo
 *   (createdAt desc dentro de cada grupo), `inTeamComunas` correcto,
 *   paginación/total en SQL, combinado con sport/city; no miembro y equipo
 *   archivado → 404.
 * - AC-C4: ?comunaId combinado con sport, limit/offset y total.
 */
type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

async function schemaState(db: Tx | typeof prisma): Promise<{ column: boolean; index: boolean; fk: boolean }> {
  const [row] = await db.$queryRaw<{ col: bigint; idx: bigint; fk: bigint }[]>`
    SELECT
      (SELECT count(*) FROM information_schema.columns WHERE table_name = 'venues' AND column_name = 'comunaId') AS col,
      (SELECT count(*) FROM pg_indexes WHERE tablename = 'venues' AND indexname = 'venues_comunaId_idx') AS idx,
      (SELECT count(*) FROM pg_constraint WHERE conname = 'venues_comunaId_fkey') AS fk`;
  return { column: Number(row.col) === 1, index: Number(row.idx) === 1, fk: Number(row.fk) === 1 };
}

async function createVenueRow(
  owner: IntUser,
  data: { name: string; comunaId: string | null; createdAt: Date; sports?: string[]; city?: string; archived?: boolean },
): Promise<string> {
  const venue = await prisma.venue.create({
    data: {
      name: data.name,
      sports: data.sports ?? ['futbol'],
      address: 'Calle Int 123',
      city: data.city ?? 'Santiago',
      archived: data.archived ?? false,
      comunaId: data.comunaId,
      createdAt: data.createdAt,
      ownerId: owner.id,
    },
  });
  return venue.id;
}

describeIntegration('Migración venue_comuna (SCRUM-47, AC-C1, Postgres real)', () => {
  const ROLLBACK = new Error('rollback intencional del ciclo down/up');
  let owner: IntUser;

  beforeAll(async () => {
    await resetDatabase();
    owner = await createUser('owner-mig@int.fenix.test');
    // Canchas "existentes" antes del ciclo (una con comuna, una sin).
    await createVenueRow(owner, { name: 'Con comuna', comunaId: 'nunoa', createdAt: new Date('2026-01-01T00:00:00Z') });
    await createVenueRow(owner, { name: 'Sin comuna', comunaId: null, createdAt: new Date('2026-01-02T00:00:00Z') });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  it('está registrada y aplicada; columna TEXT NULL sin default, índice y FK RESTRICT / ON UPDATE CASCADE', async () => {
    const { name } = venueComunaMigration();
    const rows = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
      SELECT finished_at FROM "_prisma_migrations" WHERE migration_name = ${name}`;
    expect(rows).toHaveLength(1);
    expect(rows[0].finished_at).not.toBeNull();

    const columns = await prisma.$queryRaw<{ data_type: string; is_nullable: string; column_default: string | null }[]>`
      SELECT data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'venues' AND column_name = 'comunaId'`;
    expect(columns).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);

    const fks = await prisma.$queryRaw<{ ref: string; del: string; upd: string }[]>`
      SELECT confrelid::regclass::text AS ref, confdeltype::text AS del, confupdtype::text AS upd
      FROM pg_constraint WHERE conname = 'venues_comunaId_fkey'`;
    expect(fks).toEqual([{ ref: 'comunas', del: 'r', upd: 'c' }]);
    expect(await schemaState(prisma)).toEqual({ column: true, index: true, fk: true });
  });

  it('DOWN quita FK, índice y columna sin perder canchas; UP aplica sobre canchas existentes (quedan NULL); todo se revierte', async () => {
    const { up, down } = venueComunaMigration();
    expect(down).toEqual([
      'ALTER TABLE "venues" DROP CONSTRAINT "venues_comunaId_fkey"',
      'DROP INDEX "venues_comunaId_idx"',
      'ALTER TABLE "venues" DROP COLUMN "comunaId"',
    ]);
    // 1ª sentencia: lock_timeout (review SCRUM-47); luego ADD COLUMN, índice y FK.
    expect(up).toHaveLength(4);
    expect(up[0]).toBe("SET LOCAL lock_timeout = '5s'");

    await expect(
      prisma.$transaction(
        async (tx) => {
          const [{ db }] = await tx.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
          expect(db).toBe('fenix_test');

          for (const stmt of down) await tx.$executeRawUnsafe(stmt);
          expect(await schemaState(tx)).toEqual({ column: false, index: false, fk: false });
          // Una cancha creada con el esquema PREVIO a la migración.
          await tx.$executeRaw`
            INSERT INTO "venues" ("id", "name", "sports", "address", "city", "ownerId", "updatedAt")
            VALUES ('venue-pre-migracion', 'Previa', ARRAY['futbol'], 'Calle 12345', 'Santiago', ${owner.id}, now())`;

          for (const stmt of up) await tx.$executeRawUnsafe(stmt);
          expect(await schemaState(tx)).toEqual({ column: true, index: true, fk: true });
          const rows = await tx.$queryRaw<{ n: bigint; nulls: bigint }[]>`
            SELECT count(*) AS n, count(*) FILTER (WHERE "comunaId" IS NULL) AS nulls FROM "venues"`;
          // Las 3 canchas existentes quedan con comunaId NULL (sin backfill).
          expect({ n: Number(rows[0].n), nulls: Number(rows[0].nulls) }).toEqual({ n: 3, nulls: 3 });

          throw ROLLBACK;
        },
        { timeout: 30_000 },
      ),
    ).rejects.toBe(ROLLBACK);

    // Revertido: esquema migrado y datos originales intactos.
    expect(await schemaState(prisma)).toEqual({ column: true, index: true, fk: true });
    const venues = await prisma.venue.findMany({ orderBy: { createdAt: 'asc' }, select: { name: true, comunaId: true } });
    expect(venues).toEqual([
      { name: 'Con comuna', comunaId: 'nunoa' },
      { name: 'Sin comuna', comunaId: null },
    ]);
  });
});

describeIntegration('Canchas con comuna y canchas sugeridas para un equipo (SCRUM-47, AC-C2/C3/C4, Postgres real)', () => {
  const app = createIntegrationApp();
  let captain: IntUser;
  let player: IntUser;
  let outsider: IntUser;
  let teamId: string;
  let archivedTeamId: string;
  const ids: Record<string, string> = {};

  const at = (minute: number): Date => new Date(Date.UTC(2026, 9, 20, 10, minute));

  beforeAll(async () => {
    await resetDatabase();
    captain = await createUser('cap@int.fenix.test');
    player = await createUser('jug@int.fenix.test');
    outsider = await createUser('x@int.fenix.test');

    const team = await prisma.team.create({ data: { name: 'A', sport: 'futbol' } });
    const archived = await prisma.team.create({ data: { name: 'B', sport: 'futbol', archived: true } });
    teamId = team.id;
    archivedTeamId = archived.id;
    await prisma.teamMember.createMany({
      data: [
        { teamId, userId: captain.id, role: 'capitan' },
        { teamId, userId: player.id, role: 'jugador' },
        { teamId: archivedTeamId, userId: captain.id, role: 'capitan' },
      ],
    });
    await prisma.teamComuna.createMany({ data: [{ teamId, comunaId: 'nunoa' }, { teamId, comunaId: 'macul' }] });

    // createdAt creciente: el orden "actual" (createdAt desc) es el inverso de esta lista.
    ids.n1 = await createVenueRow(outsider, { name: 'n1', comunaId: 'nunoa', createdAt: at(1), city: 'Córdoba' });
    ids.p1 = await createVenueRow(outsider, { name: 'p1', comunaId: 'providencia', createdAt: at(2) });
    ids.m1 = await createVenueRow(outsider, { name: 'm1', comunaId: 'macul', createdAt: at(3), sports: ['basquetbol'] });
    ids.l1 = await createVenueRow(outsider, { name: 'l1', comunaId: null, createdAt: at(4), city: 'CORDOBA' });
    ids.n2 = await createVenueRow(outsider, { name: 'n2', comunaId: 'nunoa', createdAt: at(5) });
    ids.p2 = await createVenueRow(outsider, { name: 'p2', comunaId: 'providencia', createdAt: at(6), city: 'Peñalolén' });
    ids.nArch = await createVenueRow(outsider, { name: 'nArch', comunaId: 'nunoa', createdAt: at(7), archived: true });
    ids.nMine = await createVenueRow(captain, { name: 'nMine', comunaId: 'nunoa', createdAt: at(8), archived: true });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function list(res: request.Response): [string, boolean | undefined][] {
    const byId = new Map(Object.entries(ids).map(([k, v]) => [v, k]));
    return (res.body.data.venues as { id: string; inTeamComunas?: boolean }[]).map((v) => [
      byId.get(v.id) ?? v.id,
      v.inTeamComunas,
    ]);
  }

  async function get(user: IntUser, query: string): Promise<request.Response> {
    return request(app).get(`/api/venues?${query}`).set('Authorization', bearerFor(user));
  }

  it('AC-C2: POST sin comunaId → 400 sin fila; con comuna inexistente → 400; válida → 201 con comuna', async () => {
    const before = await prisma.venue.count();
    const body = { name: 'Nueva', sports: ['futbol'], address: 'Calle 12345', city: 'Santiago' };

    const missing = await request(app).post('/api/venues').set('Authorization', bearerFor(captain)).send(body);
    expect(missing.status).toBe(400);
    expect(missing.body.errors).toEqual([{ field: 'comunaId', message: COMUNA_REQUIRED_ERROR }]);

    const unknown = await request(app)
      .post('/api/venues')
      .set('Authorization', bearerFor(captain))
      .send({ ...body, comunaId: 'atlantida' });
    expect(unknown.status).toBe(400);
    expect(unknown.body.errors).toEqual([{ field: 'comunaId', message: 'Comuna inválida: atlantida' }]);
    expect(await prisma.venue.count()).toBe(before);

    const created = await request(app)
      .post('/api/venues')
      .set('Authorization', bearerFor(captain))
      .send({ ...body, comunaId: 'la-reina' });
    expect(created.status).toBe(201);
    expect(created.body.data.comuna).toEqual({ id: 'la-reina', nombre: 'La Reina' });
    await prisma.venue.delete({ where: { id: created.body.data.id } }); // no altera los fixtures del resto
  });

  it('AC-C3: comunas del equipo primero (createdAt desc en cada grupo) con inTeamComunas correcto', async () => {
    const res = await get(player, `forTeamId=${teamId}`);

    expect(res.status).toBe(200);
    expect(list(res)).toEqual([
      ['n2', true],
      ['m1', true],
      ['n1', true],
      ['p2', false],
      ['l1', false],
      ['p1', false],
    ]);
    expect(res.body.data.total).toBe(6);
    expect(res.body.data.venues[0].comuna).toEqual({ id: 'nunoa', nombre: 'Ñuñoa' });
    expect(res.body.data.venues[4].comuna).toBeNull();
  });

  it('AC-C3: paginación y total en SQL sobre el orden completo (cruza el borde entre grupos)', async () => {
    const res = await get(captain, `forTeamId=${teamId}&limit=2&offset=2`);

    expect(list(res)).toEqual([
      ['n1', true],
      ['p2', false],
    ]);
    expect(res.body.data).toMatchObject({ total: 6, limit: 2, offset: 2 });

    const beyond = await get(captain, `forTeamId=${teamId}&limit=5&offset=50`);
    expect(beyond.body.data).toEqual({ venues: [], total: 6, limit: 5, offset: 50 });
  });

  it('AC-C3: se combina con sport, city (sin tildes ni mayúsculas, en SQL), comunaId e includeArchived', async () => {
    expect(list(await get(captain, `forTeamId=${teamId}&sport=basquetbol`))).toEqual([['m1', true]]);
    expect(list(await get(captain, `forTeamId=${teamId}&city=cordoba`))).toEqual([
      ['n1', true],
      ['l1', false],
    ]);
    expect(list(await get(captain, `forTeamId=${teamId}&city=penalolen`))).toEqual([['p2', false]]);
    // Comodines de LIKE se buscan literales.
    expect((await get(captain, `forTeamId=${teamId}&city=%25`)).body.data.total).toBe(0);
    expect(list(await get(captain, `forTeamId=${teamId}&comunaId=providencia`))).toEqual([
      ['p2', false],
      ['p1', false],
    ]);
    // Archivadas: solo las PROPIAS (nMine), nunca la ajena (nArch).
    const withArchived = await get(captain, `forTeamId=${teamId}&includeArchived=true&comunaId=nunoa`);
    expect(list(withArchived)).toEqual([
      ['nMine', true],
      ['n2', true],
      ['n1', true],
    ]);
  });

  it('AC-C3: sin forTeamId la clave inTeamComunas se omite', async () => {
    const res = await get(captain, 'limit=1');
    expect(res.body.data.venues[0]).not.toHaveProperty('inTeamComunas');
  });

  it('AC-C3: un equipo sin comunas lista todo en el orden actual con inTeamComunas=false', async () => {
    const lonely = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
    await prisma.teamMember.create({ data: { teamId: lonely.id, userId: outsider.id, role: 'capitan' } });

    const res = await get(outsider, `forTeamId=${lonely.id}`);
    expect(list(res)).toEqual([
      ['p2', false],
      ['n2', false],
      ['l1', false],
      ['m1', false],
      ['p1', false],
      ['n1', false],
    ]);
  });

  it('AC-C3: no miembro → 404; equipo archivado (aunque sea miembro) → 404; inexistente → 404', async () => {
    for (const [user, id] of [
      [outsider, teamId],
      [captain, archivedTeamId],
      [captain, 'no-existe'],
    ] as const) {
      const res = await get(user, `forTeamId=${id}`);
      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Equipo no encontrado');
    }
  });

  it('AC-C4: ?comunaId combinado con sport, limit/offset y total (listado normal)', async () => {
    const all = await get(outsider, 'comunaId=nunoa');
    expect(list(all)).toEqual([
      ['n2', undefined],
      ['n1', undefined],
    ]);
    expect(all.body.data.total).toBe(2);

    const paged = await get(outsider, 'comunaId=nunoa&sport=futbol&limit=1&offset=1');
    expect(list(paged)).toEqual([['n1', undefined]]);
    expect(paged.body.data).toMatchObject({ total: 2, limit: 1, offset: 1 });

    const none = await get(outsider, 'comunaId=nunoa&sport=basquetbol');
    expect(none.body.data).toEqual({ venues: [], total: 0, limit: 20, offset: 0 });

    const invalid = await get(outsider, 'comunaId=atlantida');
    expect(invalid.status).toBe(400);
    expect(invalid.body.errors).toEqual([{ field: 'comunaId', message: 'Comuna inválida: atlantida' }]);
  });

  it('PATCH asigna comuna a una cancha legada; null → 400', async () => {
    const legacy = ids.l1;
    const owner = outsider;
    const nulled = await request(app)
      .patch(`/api/venues/${legacy}`)
      .set('Authorization', bearerFor(owner))
      .send({ comunaId: null });
    expect(nulled.status).toBe(400);

    const assigned = await request(app)
      .patch(`/api/venues/${legacy}`)
      .set('Authorization', bearerFor(owner))
      .send({ comunaId: 'macul' });
    expect(assigned.status).toBe(200);
    expect(assigned.body.data.comuna).toEqual({ id: 'macul', nombre: 'Macul' });

    const res = await get(player, `forTeamId=${teamId}&city=cordoba`);
    expect(list(res)).toEqual([
      ['l1', true],
      ['n1', true],
    ]);
  });
});
