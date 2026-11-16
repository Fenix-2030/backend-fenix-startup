import request from 'supertest';
import { InvitesService } from '../../src/modules/invites/service';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-193 contra PostgreSQL REAL: invitación por enlace de punta a punta
 * (contrato SCRUM-192 §1), migración e índice único parcial, y las carreras de
 * la aceptación (lock `FOR NO KEY UPDATE` del equipo): contra un archivado en curso,
 * aceptaciones simultáneas del mismo usuario, último cupo y creación en paralelo.
 */
const APP_URL = 'http://localhost:5173';
const WAIT_LIMIT_MS = 5_000;
const ITERATIONS = 10;

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Otra conexión toma `FOR UPDATE` del equipo y lo archiva SIN commitear hasta `commit()`. */
async function holdArchiveUncommitted(teamId: string): Promise<{ commit: () => Promise<void> }> {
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

/**
 * Sesiones esperando el lock de fila del equipo que pide la aceptación (sin sleep fijo).
 * La aceptación bloquea con `FOR NO KEY UPDATE` (review B1): el patrón debe decir eso. Con el
 * patrón viejo (`FOR UPDATE`) el helper no veía la espera, el test no liberaba al archivado y la
 * aceptación terminaba en 503 por `lock_timeout` (4 s) en vez de 404.
 */
async function teamLockWaiters(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n
       FROM pg_locks l
       JOIN pg_stat_activity a ON a.pid = l.pid
      WHERE NOT l.granted
        AND a.datname = current_database()
        AND a.wait_event_type = 'Lock'
        AND a.query ILIKE '%"Team"%FOR NO KEY UPDATE%'`,
  );
  return Number(rows[0]?.n ?? 0);
}

/** Sesiones esperando un lock mientras insertan en "TeamMember" (la tupla sin commitear de otro alta). */
async function memberInsertWaiters(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT count(*) AS n
       FROM pg_stat_activity a
      WHERE a.datname = current_database()
        AND a.wait_event_type = 'Lock'
        AND a.query ILIKE '%INSERT INTO%"TeamMember"%'`,
  );
  return Number(rows[0]?.n ?? 0);
}

/** Otra conexión da de alta (teamId, userId) SIN commitear hasta `commit()`: lo que hace `addMember` a mitad de camino. */
async function holdMemberInsertUncommitted(teamId: string, userId: string): Promise<{ commit: () => Promise<void> }> {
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
      await tx.teamMember.create({ data: { teamId, userId, role: 'jugador' } });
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

async function deadlocksSoFar(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`,
  );
  return Number(rows[0]?.n ?? 0);
}

async function startAndWaitForLock(
  req: request.Test,
  waiters: () => Promise<number> = teamLockWaiters,
): Promise<{ response: Promise<request.Response>; waited: boolean }> {
  let settled = false;
  const response = req.then((res) => {
    settled = true;
    return res;
  });
  const deadline = Date.now() + WAIT_LIMIT_MS;
  while (!settled && Date.now() < deadline) {
    if ((await waiters()) > 0) {
      return { response, waited: true };
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { response, waited: false };
}

describeIntegration('Invitación por enlace (SCRUM-193, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  let teamId: string;
  let captain: IntUser;

  beforeEach(async () => {
    await resetDatabase();
    // App nueva por test: los rate limiters (en memoria) arrancan en cero.
    app = createIntegrationApp();
    world = await seedWorld();
    teamId = world.rivalTeamId; // equipo B: capitán R + jugador J
    captain = world.rivalCaptain;
  });

  afterAll(async () => {
    await resetDatabase();
  });

  const base = (): string => `/api/teams/${teamId}/invite-link`;
  const createLink = async (): Promise<{ token: string; url: string; expiresAt: string; slotsLeft: number | null; createdAt: string }> => {
    const res = await request(app).post(base()).set('Authorization', bearerFor(captain));
    expect(res.status).toBe(200);
    return res.body.data;
  };
  const accept = (token: string, user: IntUser): request.Test =>
    request(app).post(`/api/invites/${token}/accept`).set('Authorization', bearerFor(user));
  const membersOf = (id: string): Promise<{ userId: string; role: string; inviteLinkId: string | null }[]> =>
    prisma.teamMember.findMany({ where: { teamId: id }, select: { userId: true, role: true, inviteLinkId: true } });

  describe('AC-8: migración aditiva', () => {
    it('está registrada y aplicada', async () => {
      const rows = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
        SELECT finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_team_invite_links'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].finished_at).not.toBeNull();
    });

    it('TeamMember.inviteLinkId es TEXT nullable sin default', async () => {
      const columns = await prisma.$queryRaw<{ data_type: string; is_nullable: string; column_default: string | null }[]>`
        SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'TeamMember' AND column_name = 'inviteLinkId'`;
      expect(columns).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
    });

    it('TeamMember.inviteLinkId tiene índice (el SET NULL de la FK no recorre la tabla)', async () => {
      const indexes = await prisma.$queryRaw<{ indexdef: string }[]>`
        SELECT indexdef FROM pg_indexes WHERE tablename = 'TeamMember' AND indexname = 'TeamMember_inviteLinkId_idx'`;
      expect(indexes).toHaveLength(1);
      expect(indexes[0].indexdef).toContain('("inviteLinkId")');
    });

    it('el índice único parcial impide dos enlaces sin anular en el mismo equipo (y permite anulados)', async () => {
      const indexes = await prisma.$queryRaw<{ indexdef: string }[]>`
        SELECT indexdef FROM pg_indexes WHERE indexname = 'team_invite_links_one_active_per_team'`;
      expect(indexes).toHaveLength(1);
      expect(indexes[0].indexdef).toContain('UNIQUE');
      expect(indexes[0].indexdef).toContain('WHERE ("revokedAt" IS NULL)');

      const expiresAt = new Date(Date.now() + 3600_000);
      const data = { teamId, createdById: captain.id, expiresAt };
      await prisma.teamInviteLink.create({ data: { ...data, token: 'a'.repeat(43), revokedAt: new Date() } });
      await prisma.teamInviteLink.create({ data: { ...data, token: 'b'.repeat(43) } });
      await expect(prisma.teamInviteLink.create({ data: { ...data, token: 'c'.repeat(43) } })).rejects.toMatchObject({
        code: 'P2002',
      });
      await expect(prisma.teamInviteLink.create({ data: { ...data, token: 'b'.repeat(43), revokedAt: new Date() } })).rejects.toMatchObject({
        code: 'P2002',
      });
    });
  });

  it('flujo completo: crear → recuperar → vista pública → aceptar → lista de altas → rotar', async () => {
    await prisma.teamComuna.createMany({ data: [{ teamId, comunaId: 'nunoa' }, { teamId, comunaId: 'macul' }] });
    const soon = new Date(Date.now() + 2 * 86_400_000);
    await insertMatch(world, { status: 'confirmado', startAt: new Date(Date.now() - 86_400_000) }); // pasado
    await insertMatch(world, { status: 'propuesto', startAt: new Date(Date.now() + 86_400_000) }); // sin confirmar
    await insertMatch(world, { status: 'confirmado', startAt: new Date(soon.getTime() + 86_400_000) }); // más lejano
    await insertMatch(world, { status: 'confirmado', startAt: soon });

    // AC-1: crear y recuperar (un solo enlace activo).
    const before = Date.now();
    const link = await createLink();
    expect(link.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(link.url).toBe(`${APP_URL}/i/${link.token}`);
    expect(link.slotsLeft).toBeNull();
    const ttl = Date.parse(link.expiresAt) - Date.parse(link.createdAt);
    expect(ttl).toBe(7 * 86_400_000);
    expect(Date.parse(link.createdAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(await createLink()).toEqual(link);
    expect(await prisma.teamInviteLink.count({ where: { teamId } })).toBe(1);

    // AC-4: vista pública sin sesión, sin PII.
    const view = await request(app).get(`/api/invites/${link.token}`);
    expect(view.status).toBe(200);
    expect(view.body).toEqual({
      status: 'success',
      data: {
        team: { id: teamId, name: 'B', sport: 'futbol', comuna: 'Macul', memberCount: 2, maxMembers: null },
        invitedBy: { name: captain.email }, // seedWorld usa el email como `nombre`
        nextMatch: { rivalName: 'A', startAt: soon.toISOString(), venueName: 'Cancha Int' },
        expiresAt: link.expiresAt,
        slotsLeft: null,
      },
    });
    const raw = JSON.stringify(view.body);
    expect(raw).not.toContain(world.rivalPlayer.email);
    expect(raw).not.toContain(world.rivalPlayer.id);
    expect(raw).not.toContain(captain.id);

    // AC-5: aceptar con sesión; idempotente.
    const first = await accept(link.token, world.outsider);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: 'success', data: { teamId, alreadyMember: false } });
    const again = await accept(link.token, world.outsider);
    expect(again.body.data).toEqual({ teamId, alreadyMember: true });
    expect((await accept(link.token, captain)).body.data).toEqual({ teamId, alreadyMember: true });
    const members = await membersOf(teamId);
    expect(members).toHaveLength(3);
    const linkRow = await prisma.teamInviteLink.findUniqueOrThrow({ where: { token: link.token } });
    expect(members.find((m) => m.userId === world.outsider.id)).toEqual({
      userId: world.outsider.id,
      role: 'jugador',
      inviteLinkId: linkRow.id,
    });
    // El nuevo jugador ve el equipo como cualquier miembro.
    const detail = await request(app).get(`/api/teams/${teamId}`).set('Authorization', bearerFor(world.outsider));
    expect(detail.status).toBe(200);

    // AC-6: lista de altas por enlace, solo capitán.
    const mine = await request(app).get(base()).set('Authorization', bearerFor(captain));
    expect(mine.status).toBe(200);
    expect(mine.body.data.link).toEqual(link);
    expect(mine.body.data.joined).toHaveLength(1);
    expect(mine.body.data.joined[0]).toEqual({
      userId: world.outsider.id,
      name: world.outsider.email,
      joinedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
    });
    expect(Object.keys(mine.body.data.joined[0]).sort()).toEqual(['joinedAt', 'name', 'userId']);
    expect((await request(app).get(base()).set('Authorization', bearerFor(world.rivalPlayer))).status).toBe(403);
    expect((await request(app).get(base()).set('Authorization', bearerFor(world.proposer))).status).toBe(404);

    // AC-2: rotar; el anterior deja de servir de inmediato y el nuevo funciona.
    const rotated = await request(app).post(`${base()}/rotate`).set('Authorization', bearerFor(captain));
    expect(rotated.status).toBe(200);
    expect(rotated.body.data.token).not.toBe(link.token);
    const oldView = await request(app).get(`/api/invites/${link.token}`);
    expect(oldView.status).toBe(410);
    expect(oldView.body.errors[0].code).toBe('INVITE_REVOKED');
    const oldAccept = await accept(link.token, world.proposer);
    expect(oldAccept.status).toBe(410);
    expect(oldAccept.body.errors[0].code).toBe('INVITE_REVOKED');
    expect(await membersOf(teamId)).toHaveLength(3);
    expect((await request(app).get(`/api/invites/${rotated.body.data.token}`)).status).toBe(200);
    expect((await accept(rotated.body.data.token, world.proposer)).body.data).toEqual({ teamId, alreadyMember: false });
    expect(await prisma.teamInviteLink.count({ where: { teamId, revokedAt: null } })).toBe(1);
    // La lista de altas junta las de todos los enlaces del equipo.
    const after = await request(app).get(base()).set('Authorization', bearerFor(captain));
    expect(after.body.data.joined.map((j: { userId: string }) => j.userId).sort()).toEqual(
      [world.outsider.id, world.proposer.id].sort(),
    );
  });

  it('AC-3: vencido → 410 INVITE_EXPIRED en vista y aceptación; el capitán obtiene uno nuevo con POST', async () => {
    const link = await createLink();
    await prisma.teamInviteLink.update({ where: { token: link.token }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const view = await request(app).get(`/api/invites/${link.token}`);
    expect(view.status).toBe(410);
    expect(view.body.errors[0].code).toBe('INVITE_EXPIRED');
    const res = await accept(link.token, world.outsider);
    expect(res.status).toBe(410);
    expect(res.body.errors[0].code).toBe('INVITE_EXPIRED');
    expect(await membersOf(teamId)).toHaveLength(2);
    expect((await request(app).get(base()).set('Authorization', bearerFor(captain))).body.data.link).toBeNull();
    const fresh = await createLink();
    expect(fresh.token).not.toBe(link.token);
    expect(await prisma.teamInviteLink.count({ where: { teamId, revokedAt: null } })).toBe(1);
  });

  it('equipo archivado: vista y aceptación → 404 INVITE_NOT_FOUND, sin alta', async () => {
    const link = await createLink();
    await prisma.team.update({ where: { id: teamId }, data: { archived: true } });
    for (const res of [await request(app).get(`/api/invites/${link.token}`), await accept(link.token, world.outsider)]) {
      expect(res.status).toBe(404);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Esta invitación no existe',
        errors: [{ field: 'token', code: 'INVITE_NOT_FOUND', message: 'Esta invitación no existe' }],
      });
    }
    expect(await membersOf(teamId)).toHaveLength(2);
  });

  it('sin enumeración: token desconocido = mismo 404 que equipo archivado; accept sin sesión = 401', async () => {
    const res = await request(app).get(`/api/invites/${'z'.repeat(43)}`);
    expect(res.status).toBe(404);
    expect(res.body.errors[0].code).toBe('INVITE_NOT_FOUND');
    expect((await request(app).post(`/api/invites/${'z'.repeat(43)}/accept`)).status).toBe(401);
  });

  it('cuenta del token inexistente → 401 (no viola la FK ni da 500)', async () => {
    const link = await createLink();
    const res = await accept(link.token, { id: 'no-existe', email: 'ghost@int.fenix.test' });
    expect(res.status).toBe(401);
  });

  describe('AC-7: concurrencia de la aceptación', () => {
    it('archivado en curso (FOR UPDATE sin commitear) + aceptar → espera el lock y, al commitear, 404 sin alta', async () => {
      const link = await createLink();
      const held = await holdArchiveUncommitted(teamId);
      let pending: { response: Promise<request.Response>; waited: boolean };
      try {
        pending = await startAndWaitForLock(accept(link.token, world.outsider));
      } finally {
        await held.commit();
      }
      const res = await pending.response;
      expect(pending.waited).toBe(true);
      expect(res.status).toBe(404);
      expect(res.body.errors[0].code).toBe('INVITE_NOT_FOUND');
      expect((await membersOf(teamId)).map((m) => m.userId)).not.toContain(world.outsider.id);
      expect((await prisma.team.findUnique({ where: { id: teamId } }))?.archived).toBe(true);
    });

    it('B1: addMember ‖ accept del MISMO usuario, 40 pares: ningún 5xx, ningún deadlock y una sola membresía', async () => {
      const deadlocksBefore = await deadlocksSoFar();
      const link = await createLink();
      const outcomes = new Map<string, number>();
      for (let i = 0; i < 40; i += 1) {
        const user = await createUser(`par${i}@int.fenix.test`);
        const [added, accepted] = await Promise.all([
          request(app).post(`/api/teams/${teamId}/members`).set('Authorization', bearerFor(captain)).send({ email: user.email }),
          // HTTP real en los dos lados: el rate limit de aceptar es por usuario y cada par usa uno distinto.
          accept(link.token, user),
        ]);
        expect(added.status).toBeLessThan(500);
        expect(accepted.status).toBe(200);
        expect([201, 409]).toContain(added.status);
        // Exactamente uno de los dos hizo el alta.
        expect(accepted.body.data.alreadyMember).toBe(added.status === 201);
        expect(await prisma.teamMember.count({ where: { teamId, userId: user.id } })).toBe(1);
        const key = `add ${added.status} + accept alreadyMember=${accepted.body.data.alreadyMember}`;
        outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
      }
      expect(await deadlocksSoFar()).toBe(deadlocksBefore);
      expect([...outcomes.values()].reduce((a, b) => a + b, 0)).toBe(40);
    });

    it('B1: alta de addMember SIN commitear + aceptar → la aceptación NO espera el lock del equipo, espera la tupla y responde alreadyMember (rama P2002 real)', async () => {
      const link = await createLink();
      const linkRow = await prisma.teamInviteLink.findUniqueOrThrow({ where: { token: link.token } });
      const held = await holdMemberInsertUncommitted(teamId, world.outsider.id);
      let pending: { response: Promise<request.Response>; waited: boolean };
      try {
        pending = await startAndWaitForLock(accept(link.token, world.outsider), memberInsertWaiters);
      } finally {
        await held.commit();
      }
      const res = await pending.response;
      expect(pending.waited).toBe(true);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ teamId, alreadyMember: true });
      const rows = (await membersOf(teamId)).filter((m) => m.userId === world.outsider.id);
      // Una sola fila, y es la de addMember (sin inviteLinkId): no figura como "entró por enlace".
      expect(rows).toEqual([{ userId: world.outsider.id, role: 'jugador', inviteLinkId: null }]);
      expect(linkRow.revokedAt).toBeNull();
    });

    it('N2: si el punto de conexión de notificaciones lanza dentro de la transacción, el alta se revierte', async () => {
      class FailingService extends InvitesService {
        protected override async onMemberJoined(): Promise<void> {
          throw new Error('notificaciones caídas');
        }
      }
      const link = await createLink();
      const failing = new FailingService({ appBaseUrl: APP_URL });
      await expect(failing.accept(world.outsider.id, link.token)).rejects.toThrow('notificaciones caídas');
      expect((await membersOf(teamId)).some((m) => m.userId === world.outsider.id)).toBe(false);
      // Reintento con el servicio normal: entra.
      expect((await accept(link.token, world.outsider)).body.data).toEqual({ teamId, alreadyMember: false });
    });

    it('archivar (endpoint real) en carrera con aceptar: nunca queda un alta posterior al archivado', async () => {
      for (let i = 0; i < ITERATIONS; i += 1) {
        await resetDatabase();
        world = await seedWorld();
        teamId = world.rivalTeamId;
        captain = world.rivalCaptain;
        const link = await createLink();
        const [archived, accepted] = await Promise.all([
          request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearerFor(captain)),
          accept(link.token, world.outsider),
        ]);
        expect(archived.status).toBe(204);
        expect([200, 404]).toContain(accepted.status);
        const joined = (await membersOf(teamId)).some((m) => m.userId === world.outsider.id);
        expect(joined).toBe(accepted.status === 200);
      }
    });

    it('8 aceptaciones simultáneas del mismo usuario: todas 200, un solo alta, una sola con alreadyMember=false', async () => {
      const link = await createLink();
      const results = await Promise.all(Array.from({ length: 8 }, () => accept(link.token, world.outsider)));
      expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
      expect(results.filter((r) => r.body.data.alreadyMember === false)).toHaveLength(1);
      expect((await membersOf(teamId)).filter((m) => m.userId === world.outsider.id)).toHaveLength(1);
    });

    it('último cupo (tope inyectado en el servicio): dos aceptaciones simultáneas → una entra, la otra TEAM_FULL; nunca se sobrepasa', async () => {
      const service = new InvitesService({ appBaseUrl: APP_URL, maxMembers: 3 }); // B tiene 2: queda 1 cupo
      for (let i = 0; i < ITERATIONS; i += 1) {
        await resetDatabase();
        world = await seedWorld();
        teamId = world.rivalTeamId;
        captain = world.rivalCaptain;
        const link = await service.createOrGet(captain.id, teamId);
        expect(link.slotsLeft).toBe(1);
        const results = await Promise.allSettled([
          service.accept(world.outsider.id, link.token),
          service.accept(world.proposer.id, link.token),
        ]);
        const ok = results.filter((r) => r.status === 'fulfilled');
        const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
        expect(ok).toHaveLength(1);
        expect(failed).toHaveLength(1);
        expect(failed[0].reason).toMatchObject({ status: 409, errors: [{ code: 'TEAM_FULL' }] });
        expect(await prisma.teamMember.count({ where: { teamId } })).toBe(3);
        await expect(service.getPublic(link.token)).rejects.toMatchObject({ status: 409 });
        expect((await service.getForCaptain(captain.id, teamId)).link?.slotsLeft).toBe(0);
      }
    });

    it('5 usuarios compiten por 2 cupos: entran exactamente 2', async () => {
      const service = new InvitesService({ appBaseUrl: APP_URL, maxMembers: 4 });
      const link = await service.createOrGet(captain.id, teamId);
      const users = await Promise.all(Array.from({ length: 5 }, (_v, i) => createUser(`cupo${i}@int.fenix.test`)));
      const results = await Promise.allSettled(users.map((user) => service.accept(user.id, link.token)));
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
      expect(await prisma.teamMember.count({ where: { teamId } })).toBe(4);
    });

    it('6 POST de creación en paralelo: todos devuelven el MISMO enlace y queda uno solo', async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, () => request(app).post(base()).set('Authorization', bearerFor(captain))),
      );
      expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
      expect(new Set(results.map((r) => r.body.data.token)).size).toBe(1);
      expect(await prisma.teamInviteLink.count({ where: { teamId } })).toBe(1);
    });

    it('rotar en carrera con aceptar: o entró con el enlace aún vigente (200) o recibe 410 sin alta', async () => {
      for (let i = 0; i < ITERATIONS; i += 1) {
        await resetDatabase();
        world = await seedWorld();
        teamId = world.rivalTeamId;
        captain = world.rivalCaptain;
        const link = await createLink();
        const [rotated, accepted] = await Promise.all([
          request(app).post(`${base()}/rotate`).set('Authorization', bearerFor(captain)),
          accept(link.token, world.outsider),
        ]);
        expect(rotated.status).toBe(200);
        expect([200, 410]).toContain(accepted.status);
        const joined = (await membersOf(teamId)).some((m) => m.userId === world.outsider.id);
        expect(joined).toBe(accepted.status === 200);
        expect(await prisma.teamInviteLink.count({ where: { teamId, revokedAt: null } })).toBe(1);
      }
    });
  });

  describe('M2: quitar a un miembro anula el enlace vigente', () => {
    it('el expulsado no puede volver a entrar con el mismo enlace; el capitán obtiene uno nuevo', async () => {
      const link = await createLink();
      expect((await accept(link.token, world.outsider)).body.data.alreadyMember).toBe(false);
      const removed = await request(app)
        .delete(`/api/teams/${teamId}/members/${world.outsider.id}`)
        .set('Authorization', bearerFor(captain));
      expect(removed.status).toBe(204);
      const back = await accept(link.token, world.outsider);
      expect(back.status).toBe(410);
      expect(back.body.errors[0].code).toBe('INVITE_REVOKED');
      expect((await membersOf(teamId)).some((m) => m.userId === world.outsider.id)).toBe(false);
      expect((await request(app).get(base()).set('Authorization', bearerFor(captain))).body.data.link).toBeNull();
      const fresh = await createLink();
      expect(fresh.token).not.toBe(link.token);
      expect(await prisma.teamInviteLink.count({ where: { teamId, revokedAt: null } })).toBe(1);
    });

    it('un 404 al quitar (no era miembro) no anula el enlace', async () => {
      const link = await createLink();
      const res = await request(app)
        .delete(`/api/teams/${teamId}/members/${world.outsider.id}`)
        .set('Authorization', bearerFor(captain));
      expect(res.status).toBe(404);
      expect((await request(app).get(`/api/invites/${link.token}`)).status).toBe(200);
    });

    it('quitar a J en carrera con que X acepte y con rotar: sin 5xx ni deadlock; X entra solo si aceptó antes de la anulación', async () => {
      const deadlocksBefore = await deadlocksSoFar();
      for (let i = 0; i < ITERATIONS; i += 1) {
        await resetDatabase();
        world = await seedWorld();
        teamId = world.rivalTeamId;
        captain = world.rivalCaptain;
        const link = await createLink();
        const [removed, accepted, rotated] = await Promise.all([
          request(app).delete(`/api/teams/${teamId}/members/${world.rivalPlayer.id}`).set('Authorization', bearerFor(captain)),
          accept(link.token, world.outsider),
          i % 2 === 0
            ? request(app).post(`${base()}/rotate`).set('Authorization', bearerFor(captain))
            : request(app).post(base()).set('Authorization', bearerFor(captain)),
        ]);
        expect(removed.status).toBe(204);
        expect(rotated.status).toBe(200);
        expect([200, 410]).toContain(accepted.status);
        const joined = (await membersOf(teamId)).some((m) => m.userId === world.outsider.id);
        expect(joined).toBe(accepted.status === 200);
        // El enlace original quedó anulado y hay a lo sumo uno vigente.
        expect((await prisma.teamInviteLink.findUniqueOrThrow({ where: { token: link.token } })).revokedAt).not.toBeNull();
        expect(await prisma.teamInviteLink.count({ where: { teamId, revokedAt: null } })).toBeLessThanOrEqual(1);
      }
      expect(await deadlocksSoFar()).toBe(deadlocksBefore);
    });
  });

  it('quitar del equipo a quien entró por enlace lo saca de la lista; borrar el equipo arrastra sus enlaces', async () => {
    const link = await createLink();
    await accept(link.token, world.outsider);
    const removed = await request(app)
      .delete(`/api/teams/${teamId}/members/${world.outsider.id}`)
      .set('Authorization', bearerFor(captain));
    expect(removed.status).toBe(204);
    expect((await request(app).get(base()).set('Authorization', bearerFor(captain))).body.data.joined).toEqual([]);
    await prisma.team.delete({ where: { id: teamId } });
    expect(await prisma.teamInviteLink.count()).toBe(0);
  });
});
