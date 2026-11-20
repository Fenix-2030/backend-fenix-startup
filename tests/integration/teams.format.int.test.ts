import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';
import { FORMAT_SPORT_ERROR } from '../../src/modules/teams/validation';

/**
 * SCRUM-220 (contrato de gestión deportiva §1) contra PostgreSQL REAL:
 * migración `team_format` (columna nullable + CHECK), equipos existentes en
 * nulo, crear/editar con formato, autorización, y la carrera "cambiar deporte"
 * vs "poner formato" (se decide con la fila del equipo bloqueada: nunca queda
 * un formato en un equipo que no es de fútbol, y nunca un 500 por el CHECK).
 * El 503 por lock_timeout del PATCH con formato está en lockTimeout.int.test.ts
 * (esa suite acorta `TX_LOCK_TIMEOUT_MS`; acá rige el de producción).
 */
const ITERATIONS = 15;
const CHECK_NAME = 'Team_format_check';
const WAIT_LIMIT_MS = 3_000;

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Otra conexión toma `FOR UPDATE` del equipo, ejecuta `change` SIN commitear y
 * espera hasta `commit()`: una edición o un archivado "a mitad de camino".
 */
async function holdTeamChangeUncommitted(
  teamId: string,
  change: (tx: Tx) => Promise<unknown>,
): Promise<{ commit: () => Promise<void> }> {
  let ready!: () => void;
  const taken = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = prisma.$transaction(
    async (tx: Tx) => {
      await tx.$queryRawUnsafe(`SELECT "id" FROM "Team" WHERE "id" = $1 FOR UPDATE`, teamId);
      await change(tx);
      ready();
      await released;
    },
    { timeout: 20_000 },
  );
  await taken;
  return {
    commit: async () => {
      release();
      await holder;
    },
  };
}

/** Sesiones de esta base esperando un lock con una sentencia sobre "Team" (sin sleep fijo). */
async function teamLockWaiters(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n
       FROM pg_stat_activity a
      WHERE a.datname = current_database()
        AND a.pid <> pg_backend_pid()
        AND a.wait_event_type = 'Lock'
        AND a.query ILIKE '%"Team"%'`,
  );
  return Number(rows[0]?.n ?? 0);
}

/** Espera (con tope) a que el PATCH en vuelo quede bloqueado detrás del lock retenido. */
async function waitForTeamLockWaiter(): Promise<void> {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (Date.now() < deadline) {
    if ((await teamLockWaiters()) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('el PATCH no llegó a esperar el lock del equipo');
}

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

describeIntegration('Formato del equipo (SCRUM-220, Postgres real)', () => {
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

  function post(user: IntUser, body: Record<string, unknown>): request.Test {
    return request(app).post('/api/teams').set('Authorization', bearerFor(user)).send(body);
  }

  function patch(user: IntUser, teamId: string, body: Record<string, unknown>): request.Test {
    return request(app).patch(`/api/teams/${teamId}`).set('Authorization', bearerFor(user)).send(body);
  }

  function detail(user: IntUser, teamId: string): request.Test {
    return request(app).get(`/api/teams/${teamId}`).set('Authorization', bearerFor(user));
  }

  async function rowOf(teamId: string): Promise<{ sport: string; format: string | null; name: string } | null> {
    return prisma.team.findUnique({ where: { id: teamId }, select: { sport: true, format: true, name: true } });
  }

  /** Equipo nuevo de fútbol con capitán propio (para las carreras: una fila fresca por iteración). */
  async function freshTeam(tag: string, format: string | null): Promise<{ teamId: string; captain: IntUser }> {
    const captain = await createUser(`cap-${tag}@int.fenix.test`);
    const team = await prisma.team.create({ data: { name: `Equipo ${tag}`, sport: 'futbol', format } });
    await prisma.teamMember.create({ data: { teamId: team.id, userId: captain.id, role: 'capitan' } });
    return { teamId: team.id, captain };
  }

  describe('AC1 · migración aditiva con CHECK', () => {
    it('la migración está registrada y aplicada', async () => {
      const rows = await prisma.$queryRaw<{ migration_name: string; finished_at: Date | null }[]>`
        SELECT migration_name, finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_team_format'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].finished_at).not.toBeNull();
    });

    it('"Team"."format" es TEXT nullable sin default y existe el CHECK', async () => {
      const columns = await prisma.$queryRaw<{ data_type: string; is_nullable: string; column_default: string | null }[]>`
        SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'Team' AND column_name = 'format'`;
      expect(columns).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);

      const checks = await prisma.$queryRaw<{ convalidated: boolean }[]>`
        SELECT convalidated FROM pg_constraint WHERE conname = ${CHECK_NAME} AND contype = 'c'`;
      expect(checks).toEqual([{ convalidated: true }]);
    });

    it('el CHECK acepta los 3 tokens con fútbol y NULL con cualquier deporte', async () => {
      for (const format of ['f5', 'f7', 'f11', null]) {
        const team = await prisma.team.create({ data: { name: `ok-${format}`, sport: 'futbol', format } });
        expect((await rowOf(team.id))?.format).toBe(format);
      }
      for (const sport of ['basquetbol', 'otro']) {
        const team = await prisma.team.create({ data: { name: `ok-${sport}`, sport } });
        expect((await rowOf(team.id))?.format).toBeNull();
      }
    });

    it.each(['f9', 'F7', '', 'f 5', '7'])('el CHECK rechaza el token %p (23514)', async (format) => {
      const err = await captureError(() => prisma.team.create({ data: { name: 'malo', sport: 'futbol', format } }));
      expect(sqlState(err)).toBe('23514');
      expect(await prisma.team.count({ where: { name: 'malo' } })).toBe(0);
    });

    it.each(['basquetbol', 'otro'])('el CHECK rechaza un formato con sport=%s, al insertar y al cambiar solo el deporte', async (sport) => {
      const insert = await captureError(() => prisma.team.create({ data: { name: 'malo', sport, format: 'f7' } }));
      expect(sqlState(insert)).toBe('23514');
      expect(await prisma.team.count({ where: { name: 'malo' } })).toBe(0);

      // Un UPDATE que cambia el deporte sin limpiar el formato (lo que hacía el código anterior).
      await prisma.team.update({ where: { id: world.proposerTeamId }, data: { format: 'f7' } });
      const update = await captureError(() =>
        prisma.team.update({ where: { id: world.proposerTeamId }, data: { sport } }),
      );
      expect(sqlState(update)).toBe('23514');
      expect(await rowOf(world.proposerTeamId)).toMatchObject({ sport: 'futbol', format: 'f7' });
    });
  });

  describe('AC1 y AC4 · equipos existentes (formato en nulo) siguen funcionando', () => {
    it('filas creadas sin la columna quedan en NULL y salen con `format: null` en detalle y lista', async () => {
      // seedWorld crea los equipos como el código anterior: sin mencionar `format`.
      expect((await rowOf(world.proposerTeamId))?.format).toBeNull();
      expect((await rowOf(world.rivalTeamId))?.format).toBeNull();

      const asCaptain = await detail(world.rivalCaptain, world.rivalTeamId);
      const asPlayer = await detail(world.rivalPlayer, world.rivalTeamId);
      for (const res of [asCaptain, asPlayer]) {
        expect(res.status).toBe(200);
        expect(res.body.data.format).toBeNull();
        expect(res.body.data.sport).toBe('futbol');
        expect(res.body.data.members).toHaveLength(2);
      }

      const list = await request(app).get('/api/teams').set('Authorization', bearerFor(world.rivalPlayer));
      expect(list.status).toBe(200);
      expect(list.body.data.teams).toEqual([expect.objectContaining({ id: world.rivalTeamId, format: null })]);
    });

    it('editar un equipo existente sin tocar el formato sigue igual (nombre, deporte, comunas)', async () => {
      const renamed = await patch(world.proposer, world.proposerTeamId, { name: 'A renombrado' });
      expect(renamed.status).toBe(200);
      expect(renamed.body.data).toMatchObject({ name: 'A renombrado', sport: 'futbol', format: null });

      const comunas = await patch(world.proposer, world.proposerTeamId, { comunaIds: ['nunoa'] });
      expect(comunas.status).toBe(200);
      expect(comunas.body.data.format).toBeNull();

      const sport = await patch(world.proposer, world.proposerTeamId, { sport: 'basquetbol' });
      expect(sport.status).toBe(200);
      expect(sport.body.data).toMatchObject({ sport: 'basquetbol', format: null });
      expect(await rowOf(world.proposerTeamId)).toMatchObject({ sport: 'basquetbol', format: null });
    });

    it('un cliente actual (POST sin `format`) crea el equipo con formato nulo', async () => {
      const res = await post(world.outsider, { name: 'Cliente viejo', sport: 'futbol' });
      expect(res.status).toBe(201);
      expect(res.body.data.format).toBeNull();
      expect((await rowOf(res.body.data.id))?.format).toBeNull();
    });
  });

  describe('AC2 · POST /api/teams', () => {
    it.each(['f5', 'f7', 'f11'])('fútbol con format=%s → 201, guardado y devuelto en detalle y lista', async (format) => {
      const res = await post(world.outsider, { name: `Nuevo ${format}`, sport: 'futbol', format });
      expect(res.status).toBe(201);
      expect(res.body.data.format).toBe(format);
      const teamId = res.body.data.id as string;
      expect(await rowOf(teamId)).toMatchObject({ sport: 'futbol', format });

      const list = await request(app).get('/api/teams').set('Authorization', bearerFor(world.outsider));
      expect(list.body.data.teams).toEqual([expect.objectContaining({ id: teamId, format })]);
    });

    it.each(['basquetbol', 'otro'])('sport=%s con formato → 400 en `format` y no se crea ninguna fila', async (sport) => {
      const before = await prisma.team.count();
      const res = await post(world.outsider, { name: 'No es fútbol', sport, format: 'f7' });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
      expect(await prisma.team.count()).toBe(before);
      expect(await prisma.teamMember.count({ where: { userId: world.outsider.id } })).toBe(0);
    });

    it('token inválido → 400 en `format` (la app lo frena antes del CHECK) y no se crea nada', async () => {
      const before = await prisma.team.count();
      const res = await post(world.outsider, { name: 'Token malo', sport: 'futbol', format: 'f9' });
      expect(res.status).toBe(400);
      expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual(['format']);
      expect(await prisma.team.count()).toBe(before);
    });
  });

  describe('AC3 · PATCH /api/teams/:teamId', () => {
    it('el capitán pone, cambia y quita el formato', async () => {
      const set = await patch(world.rivalCaptain, world.rivalTeamId, { format: 'f7' });
      expect(set.status).toBe(200);
      expect(set.body.data.format).toBe('f7');
      expect((await rowOf(world.rivalTeamId))?.format).toBe('f7');

      const changed = await patch(world.rivalCaptain, world.rivalTeamId, { format: 'f11' });
      expect(changed.status).toBe(200);
      expect((await rowOf(world.rivalTeamId))?.format).toBe('f11');

      const cleared = await patch(world.rivalCaptain, world.rivalTeamId, { format: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.format).toBeNull();
      expect((await rowOf(world.rivalTeamId))?.format).toBeNull();
    });

    it('solo el capitán: jugador 403, no-miembro 404 (como un equipo inexistente), sin token 401; nada cambia', async () => {
      await prisma.team.update({ where: { id: world.rivalTeamId }, data: { format: 'f7' } });

      const asPlayer = await patch(world.rivalPlayer, world.rivalTeamId, { format: 'f5' });
      expect(asPlayer.status).toBe(403);

      const asOutsider = await patch(world.outsider, world.rivalTeamId, { format: 'f5' });
      const missing = await patch(world.outsider, 'no-existe', { format: 'f5' });
      expect(asOutsider.status).toBe(404);
      expect(asOutsider.body).toEqual(missing.body);

      const anonymous = await request(app).patch(`/api/teams/${world.rivalTeamId}`).send({ format: 'f5' });
      expect(anonymous.status).toBe(401);

      expect((await rowOf(world.rivalTeamId))?.format).toBe('f7');
    });

    it.each(['basquetbol', 'otro'])('si el deporte pasa a %s, el formato queda en NULL en la base', async (sport) => {
      await prisma.team.update({ where: { id: world.rivalTeamId }, data: { format: 'f7' } });
      const res = await patch(world.rivalCaptain, world.rivalTeamId, { sport });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ sport, format: null });
      expect(await rowOf(world.rivalTeamId)).toMatchObject({ sport, format: null });
    });

    it('equipo que no es de fútbol: poner formato → 400 en `format`; con `sport: futbol` en el mismo body sí', async () => {
      await prisma.team.update({ where: { id: world.rivalTeamId }, data: { sport: 'basquetbol' } });

      const rejected = await patch(world.rivalCaptain, world.rivalTeamId, { name: 'No debe quedar', format: 'f5' });
      expect(rejected.status).toBe(400);
      expect(rejected.body.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
      expect(await rowOf(world.rivalTeamId)).toMatchObject({ name: 'B', sport: 'basquetbol', format: null });

      const both = await patch(world.rivalCaptain, world.rivalTeamId, { sport: 'futbol', format: 'f5' });
      expect(both.status).toBe(200);
      expect(await rowOf(world.rivalTeamId)).toMatchObject({ sport: 'futbol', format: 'f5' });
    });

    it('formato + comunas en el mismo PATCH: se aplican juntos; si el formato no vale, las comunas no cambian', async () => {
      const ok = await patch(world.rivalCaptain, world.rivalTeamId, { format: 'f11', comunaIds: ['nunoa', 'macul'] });
      expect(ok.status).toBe(200);
      expect(ok.body.data.format).toBe('f11');
      expect(ok.body.data.comunas.map((c: { id: string }) => c.id).sort()).toEqual(['macul', 'nunoa']);

      await patch(world.rivalCaptain, world.rivalTeamId, { sport: 'otro' });
      const rejected = await patch(world.rivalCaptain, world.rivalTeamId, { format: 'f5', comunaIds: ['providencia'] });
      expect(rejected.status).toBe(400);
      const links = await prisma.teamComuna.findMany({ where: { teamId: world.rivalTeamId }, select: { comunaId: true } });
      expect(links.map((link) => link.comunaId).sort()).toEqual(['macul', 'nunoa']);
    });

    it('equipo archivado → 404 y el formato no cambia', async () => {
      await prisma.team.update({ where: { id: world.rivalTeamId }, data: { format: 'f7', archived: true } });
      const res = await patch(world.rivalCaptain, world.rivalTeamId, { format: 'f5' });
      expect(res.status).toBe(404);
      expect((await rowOf(world.rivalTeamId))?.format).toBe('f7');
    });
  });

  describe('carreras (el formato se decide con la fila del equipo bloqueada)', () => {
    /**
     * Deterministas: la otra operación queda a mitad de camino (lock tomado, sin
     * commit), el PATCH se lanza, se espera a verlo bloqueado y recién ahí se
     * commitea. Sin el lock del equipo, el PATCH decidiría con el deporte viejo
     * y terminaría en 500 por el CHECK (o editando un equipo archivado).
     */
    it('un cambio de deporte en curso (sin commitear): "poner formato" espera y responde 400 con el deporte nuevo', async () => {
      const { teamId, captain } = await freshTeam('det-sport', null);
      const other = await holdTeamChangeUncommitted(teamId, (tx) =>
        tx.$executeRawUnsafe(`UPDATE "Team" SET "sport" = 'basquetbol' WHERE "id" = $1`, teamId),
      );
      const pending = patch(captain, teamId, { format: 'f5' }).then((res) => res);
      try {
        await waitForTeamLockWaiter();
      } finally {
        await other.commit();
      }
      const res = await pending;
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
      expect(await rowOf(teamId)).toMatchObject({ sport: 'basquetbol', format: null });
    });

    it('un "poner formato" en curso (sin commitear): "deporte → otro" espera y deja el formato en NULL', async () => {
      const { teamId, captain } = await freshTeam('det-format', null);
      const other = await holdTeamChangeUncommitted(teamId, (tx) =>
        tx.$executeRawUnsafe(`UPDATE "Team" SET "format" = 'f7' WHERE "id" = $1`, teamId),
      );
      const pending = patch(captain, teamId, { sport: 'otro' }).then((res) => res);
      try {
        await waitForTeamLockWaiter();
      } finally {
        await other.commit();
      }
      const res = await pending;
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ sport: 'otro', format: null });
      expect(await rowOf(teamId)).toMatchObject({ sport: 'otro', format: null });
    });

    it('un archivado en curso (sin commitear): "poner formato" espera y responde 404 sin escribir', async () => {
      const { teamId, captain } = await freshTeam('det-archive', null);
      const other = await holdTeamChangeUncommitted(teamId, (tx) =>
        tx.$executeRawUnsafe(`UPDATE "Team" SET "archived" = true WHERE "id" = $1`, teamId),
      );
      const pending = patch(captain, teamId, { format: 'f7' }).then((res) => res);
      try {
        await waitForTeamLockWaiter();
      } finally {
        await other.commit();
      }
      const res = await pending;
      expect(res.status).toBe(404);
      const row = await prisma.team.findUnique({ where: { id: teamId }, select: { archived: true, format: true } });
      expect(row).toEqual({ archived: true, format: null });
    });

    // Las tres siguientes son de humo (Promise.all sin controlar el orden): cualquier
    // intercalado debe dar el resultado de ALGUNA secuencia serial y nunca un 500.
    it(`"deporte → básquetbol" vs "formato → f5", ${ITERATIONS} veces: nunca 500 y nunca queda formato sin fútbol`, async () => {
      for (let i = 0; i < ITERATIONS; i += 1) {
        const { teamId, captain } = await freshTeam(`sf-${i}`, i % 2 === 0 ? null : 'f7');
        const [sportRes, formatRes] = await Promise.all([
          patch(captain, teamId, { sport: 'basquetbol' }),
          patch(captain, teamId, { format: 'f5' }),
        ]);
        expect(sportRes.status).toBe(200);
        // El de formato corrió antes (200) o después del cambio de deporte (400): nunca 500.
        expect([200, 400]).toContain(formatRes.status);
        if (formatRes.status === 400) {
          expect(formatRes.body.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
        }
        // En cualquiera de los dos órdenes seriales el final es el mismo.
        expect(await rowOf(teamId)).toMatchObject({ sport: 'basquetbol', format: null });
      }
    });

    it(`"fútbol + f11" vs "deporte → otro" sobre un equipo de básquetbol, ${ITERATIONS} veces: gana uno entero`, async () => {
      for (let i = 0; i < ITERATIONS; i += 1) {
        const { teamId, captain } = await freshTeam(`fo-${i}`, null);
        await prisma.team.update({ where: { id: teamId }, data: { sport: 'basquetbol' } });
        const [futbolRes, otroRes] = await Promise.all([
          patch(captain, teamId, { sport: 'futbol', format: 'f11' }),
          patch(captain, teamId, { sport: 'otro' }),
        ]);
        expect(futbolRes.status).toBe(200);
        expect(otroRes.status).toBe(200);
        const row = await rowOf(teamId);
        // Resultado de ALGUNA secuencia serial: (futbol, f11) o (otro, null). Nunca (otro, f11).
        expect([
          { sport: 'futbol', format: 'f11' },
          { sport: 'otro', format: null },
        ]).toContainEqual({ sport: row?.sport, format: row?.format });
      }
    });

    it(`"poner formato" vs "archivar el equipo", ${ITERATIONS} veces: 200 o 404, nunca 500, y el equipo queda archivado`, async () => {
      for (let i = 0; i < ITERATIONS; i += 1) {
        const { teamId, captain } = await freshTeam(`ar-${i}`, null);
        const [formatRes, archiveRes] = await Promise.all([
          patch(captain, teamId, { format: 'f7' }),
          request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearerFor(captain)),
        ]);
        expect(archiveRes.status).toBe(204);
        expect([200, 404]).toContain(formatRes.status);
        const row = await prisma.team.findUnique({ where: { id: teamId }, select: { archived: true, format: true } });
        expect(row?.archived).toBe(true);
        expect(row?.format).toBe(formatRes.status === 200 ? 'f7' : null);
      }
    });
  });

  describe('AC5 · el formato no limita el plantel ni cambia el enlace de invitación', () => {
    it('equipo f5 con 8 miembros: el enlace sale con slotsLeft null y aceptar sigue sumando gente', async () => {
      const { teamId, captain } = await freshTeam('cupos', 'f5');
      for (let i = 0; i < 7; i += 1) {
        const member = await createUser(`m${i}@int.fenix.test`);
        const added = await request(app)
          .post(`/api/teams/${teamId}/members`)
          .set('Authorization', bearerFor(captain))
          .send({ email: member.email });
        expect(added.status).toBe(201);
      }
      expect(await prisma.teamMember.count({ where: { teamId } })).toBe(8);

      const link = await request(app).post(`/api/teams/${teamId}/invite-link`).set('Authorization', bearerFor(captain));
      expect(link.status).toBe(200);
      expect(link.body.data.slotsLeft).toBeNull();

      const publicView = await request(app).get(`/api/invites/${link.body.data.token}`);
      expect(publicView.status).toBe(200);
      expect(publicView.body.data.slotsLeft).toBeNull();
      expect(publicView.body.data.team.maxMembers).toBeNull();

      const newcomer = await createUser('nueva@int.fenix.test');
      const accepted = await request(app)
        .post(`/api/invites/${link.body.data.token}/accept`)
        .set('Authorization', bearerFor(newcomer));
      expect(accepted.status).toBe(200);
      expect(await prisma.teamMember.count({ where: { teamId } })).toBe(9);

      // Bajar el formato con el plantel ya grande tampoco falla ni quita a nadie.
      const lowered = await patch(captain, teamId, { format: 'f5' });
      expect(lowered.status).toBe(200);
      expect(lowered.body.data.members).toHaveLength(9);
    });
  });
});
