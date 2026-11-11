import request from 'supertest';
import { bearerFor, createIntegrationApp, describeIntegration, prisma, resetDatabase, type IntUser } from './helpers/db';

/**
 * SCRUM-153 (security) contra PostgreSQL REAL: la transferencia de capitanía
 * (`PATCH /members/:userId`) y quitar un miembro (`DELETE /members/:userId`)
 * re-verifican `team.archived` DENTRO de su transacción, bajo `FOR SHARE` de la
 * fila del equipo (primer lock, orden global de src/utils/dbLocks.ts). Un
 * archivado que commitea entre el pre-chequeo (`requireCaptain`, sin lock) y la
 * transacción ya no deja cambiar roles ni miembros de un equipo archivado.
 */
const ITERATIONS = 20;
const WAIT_LIMIT_MS = 5_000;

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

interface Held {
  commit: () => Promise<void>;
}

/**
 * Otra conexión abre una transacción, toma `FOR UPDATE` sobre la fila del
 * equipo y pone `archived = true` SIN commitear hasta `commit()` (lo que hace
 * `archive` en su paso 1 y 5).
 */
async function holdArchiveUncommitted(teamId: string): Promise<Held> {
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
      await tx.$executeRawUnsafe(`UPDATE "Team" SET "archived" = true WHERE "id" = $1`, teamId);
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

/** Sesiones esperando un lock sobre la tabla "Team" (pg_locks + pg_stat_activity, sin sleep fijo). */
async function teamLockWaiters(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n
       FROM pg_locks l
       JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted
        AND a.datname = current_database()
        AND a.wait_event_type = 'Lock'
        AND a.query ILIKE '%"Team"%FOR SHARE%'`,
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Lanza el request y espera a que quede bloqueado en el lock del equipo o a que
 * termine sin bloquearse (código previo al fix: no toma ese lock).
 */
async function startAndWaitForLock(req: request.Test): Promise<{ response: Promise<request.Response>; waited: boolean }> {
  let settled = false;
  const response = req.then((res) => {
    settled = true;
    return res;
  });
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!settled && Date.now() < deadline) {
    if ((await teamLockWaiters()) > 0) {
      return { response, waited: true };
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { response, waited: false };
}

describeIntegration('Equipo archivado en carrera con transferencia / remove (SCRUM-153, Postgres real)', () => {
  const app = createIntegrationApp();
  let a: IntUser;
  let b: IntUser;
  let teamId: string;

  async function user(email: string, nombre: string): Promise<IntUser> {
    const row = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', nombre } });
    return { id: row.id, email: row.email };
  }

  async function seed(): Promise<void> {
    await resetDatabase();
    a = await user('a153@int.fenix.test', 'Capitán A');
    b = await user('b153@int.fenix.test', 'Jugador B');
    const team = await prisma.team.create({ data: { name: 'Equipo 153', sport: 'futbol' } });
    teamId = team.id;
    await prisma.teamMember.createMany({
      data: [
        { teamId, userId: a.id, role: 'capitan' },
        { teamId, userId: b.id, role: 'jugador' },
      ],
    });
  }

  const transfer = (): request.Test =>
    request(app).patch(`/api/teams/${teamId}/members/${b.id}`).set('Authorization', bearerFor(a)).send({ role: 'capitan' });
  const remove = (): request.Test =>
    request(app).delete(`/api/teams/${teamId}/members/${b.id}`).set('Authorization', bearerFor(a));
  const archive = (): request.Test => request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearerFor(a));

  async function roleOf(userId: string): Promise<string | undefined> {
    const row = await prisma.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } });
    return row?.role;
  }

  async function isArchived(): Promise<boolean | undefined> {
    return (await prisma.team.findUnique({ where: { id: teamId } }))?.archived;
  }

  beforeEach(seed);

  afterAll(async () => {
    await resetDatabase();
  });

  it('AC-1: archivado sin commitear (FOR UPDATE) + PATCH de transferencia → espera el lock y, al commitear, 404 con roles intactos', async () => {
    const held = await holdArchiveUncommitted(teamId);
    let pending: { response: Promise<request.Response>; waited: boolean };
    try {
      pending = await startAndWaitForLock(transfer());
    } finally {
      await held.commit();
    }
    const res = await pending.response;

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    expect(pending.waited).toBe(true);
    expect(await roleOf(a.id)).toBe('capitan');
    expect(await roleOf(b.id)).toBe('jugador');
    expect(await isArchived()).toBe(true);
  });

  it('AC-2: archivado sin commitear + DELETE de miembro → espera el lock y, al commitear, 404 y B sigue siendo miembro', async () => {
    const held = await holdArchiveUncommitted(teamId);
    let pending: { response: Promise<request.Response>; waited: boolean };
    try {
      pending = await startAndWaitForLock(remove());
    } finally {
      await held.commit();
    }
    const res = await pending.response;

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    expect(pending.waited).toBe(true);
    expect(await roleOf(b.id)).toBe('jugador');
    expect(await roleOf(a.id)).toBe('capitan');
    expect(await isArchived()).toBe(true);
  });

  it('AC-4: equipo ya archivado antes de la llamada → PATCH y DELETE siguen en 404', async () => {
    await prisma.team.update({ where: { id: teamId }, data: { archived: true } });

    expect((await transfer()).status).toBe(404);
    expect((await remove()).status).toBe(404);
    expect(await roleOf(a.id)).toBe('capitan');
    expect(await roleOf(b.id)).toBe('jugador');
  });

  it('AC-4: sin carrera, transferir y quitar se comportan igual que hoy', async () => {
    const res = await transfer();
    expect(res.status).toBe(200);
    expect(await roleOf(b.id)).toBe('capitan');
    expect(await roleOf(a.id)).toBe('jugador');

    // B (nuevo capitán) quita a A.
    const del = await request(app).delete(`/api/teams/${teamId}/members/${a.id}`).set('Authorization', bearerFor(b));
    expect(del.status).toBe(204);
    expect(await roleOf(a.id)).toBeUndefined();
  });

  it(`AC-3 (${ITERATIONS} iteraciones): archivar ‖ transferir a B en paralelo → sin 500/503 (40P01), siempre un capitán y roles coherentes`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      await seed();
      const [arch, tr] = await Promise.all([archive(), transfer()]);

      expect([500, 503]).not.toContain(arch.status);
      expect([500, 503]).not.toContain(tr.status);
      expect([204, 403]).toContain(arch.status);
      expect([200, 404]).toContain(tr.status);
      expect(await prisma.teamMember.count({ where: { teamId, role: 'capitan' } })).toBe(1);

      if (tr.status === 404) {
        // El archivado ganó: roles como antes.
        expect(arch.status).toBe(204);
        expect(await roleOf(a.id)).toBe('capitan');
        expect(await roleOf(b.id)).toBe('jugador');
        expect(await isArchived()).toBe(true);
      } else {
        // La transferencia ganó: A ya no es capitán y su archivado se rechaza (403), equipo activo.
        expect(arch.status).toBe(403);
        expect(await roleOf(b.id)).toBe('capitan');
        expect(await roleOf(a.id)).toBe('jugador');
        expect(await isArchived()).toBe(false);
      }
    }
  }, 120_000);
});
