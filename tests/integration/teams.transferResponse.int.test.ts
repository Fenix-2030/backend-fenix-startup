import request from 'supertest';
import { bearerFor, createIntegrationApp, describeIntegration, prisma, resetDatabase, type IntUser } from './helpers/db';

/**
 * SCRUM-113 (security, PII) contra PostgreSQL REAL: la respuesta del PATCH de
 * transferencia de capitanía (A → B) lleva emails (SCRUM-96 AC-3), pero se lee
 * DENTRO de la transacción, antes del commit. Así un miembro C que el NUEVO
 * capitán agregue apenas la transferencia se commitea nunca sale con email en
 * esa respuesta al ex-capitán A.
 */
const ITERATIONS = 20;

interface MemberJson {
  role: string;
  user: { id: string; name: string; email?: string };
}

describeIntegration('Transferencia de capitanía: respuesta leída antes del commit (SCRUM-113, Postgres real)', () => {
  const app = createIntegrationApp();
  let a: IntUser;
  let b: IntUser;
  let c: IntUser;
  let teamId: string;

  async function user(email: string, nombre: string): Promise<IntUser> {
    const row = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', nombre } });
    return { id: row.id, email: row.email };
  }

  async function seed(): Promise<void> {
    await resetDatabase();
    a = await user('a113@int.fenix.test', 'Capitán A');
    b = await user('b113@int.fenix.test', 'Jugador B');
    c = await user('c113@int.fenix.test', 'Usuario C');
    const team = await prisma.team.create({ data: { name: 'Equipo 113', sport: 'futbol' } });
    teamId = team.id;
    await prisma.teamMember.createMany({
      data: [
        { teamId, userId: a.id, role: 'capitan' },
        { teamId, userId: b.id, role: 'jugador' },
      ],
    });
  }

  function transfer(): request.Test {
    return request(app)
      .patch(`/api/teams/${teamId}/members/${b.id}`)
      .set('Authorization', bearerFor(a))
      .send({ role: 'capitan' });
  }

  function addC(): request.Test {
    return request(app).post(`/api/teams/${teamId}/members`).set('Authorization', bearerFor(b)).send({ email: c.email });
  }

  async function roleOf(userId: string): Promise<string | undefined> {
    const row = await prisma.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } });
    return row?.role;
  }

  beforeEach(seed);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
  });

  it('AC-1: transferencia A→B → 200 con los miembros CON email (SCRUM-96 AC-3) y roles B capitán / A jugador', async () => {
    const res = await transfer();

    expect(res.status).toBe(200);
    const members = res.body.data.members as MemberJson[];
    expect(members.map((m) => [m.user.id, m.role, m.user.email]).sort()).toEqual(
      [
        [a.id, 'jugador', a.email],
        [b.id, 'capitan', b.email],
      ].sort(),
    );
    expect(await roleOf(b.id)).toBe('capitan');
    expect(await roleOf(a.id)).toBe('jugador');
  });

  it('AC-2 (peor caso, determinista): B agrega a C justo después del commit y antes de que A reciba la respuesta → C no aparece con email', async () => {
    // Se envuelve $transaction: al resolver (commit hecho), B (ya capitán) agrega a C por HTTP
    // ANTES de que changeRole siga. Con la lectura fuera de la transacción (código previo),
    // la respuesta a A incluía a C con email; con el fix ya estaba armada antes del commit.
    const realTransaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    let addStatus: number | undefined;
    jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      const result = await realTransaction(...args);
      addStatus = (await addC()).status;
      return result;
    }) as unknown as typeof prisma.$transaction);

    const res = await transfer();

    expect(addStatus).toBe(201); // el alta de C ocurrió en la ventana, como capitán
    expect(res.status).toBe(200);
    expect(res.text).not.toContain(c.email);
    const ids = (res.body.data.members as MemberJson[]).map((m) => m.user.id);
    expect(ids).not.toContain(c.id);
    expect(await roleOf(c.id)).toBe('jugador');
  });

  it(`AC-2 (carrera real, ${ITERATIONS} iteraciones): PATCH A→B ‖ POST /members de B → la respuesta a A nunca trae el email de C`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      await seed();
      // B reintenta el alta mientras no sea capitán (403), para caer lo antes posible tras el commit.
      const addLoop = (async (): Promise<number> => {
        for (let attempt = 0; attempt < 200; attempt += 1) {
          const r = await addC();
          if (r.status !== 403) return r.status;
        }
        return 403;
      })();
      const [res, addStatus] = await Promise.all([transfer(), addLoop]);

      expect(res.status).toBe(200);
      expect(res.text).not.toContain(c.email);
      const cInResponse = (res.body.data.members as MemberJson[]).find((m) => m.user.id === c.id);
      expect(cInResponse?.user.email).toBeUndefined();
      // Estado final coherente: B capitán, A jugador, C miembro si el alta tuvo éxito.
      expect(await roleOf(b.id)).toBe('capitan');
      expect(await roleOf(a.id)).toBe('jugador');
      expect(addStatus).toBe(201);
      expect(await roleOf(c.id)).toBe('jugador');
      expect(await prisma.teamMember.count({ where: { teamId, role: 'capitan' } })).toBe(1);
    }
  }, 120_000);

  it('AC-3 (estructural): durante el PATCH, ninguna lectura de la respuesta usa el cliente global después del $transaction', async () => {
    const events: string[] = [];
    const realTransaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
    jest.spyOn(prisma, '$transaction').mockImplementation((async (...args: unknown[]) => {
      const result = await realTransaction(...args);
      events.push('commit');
      return result;
    }) as unknown as typeof prisma.$transaction);
    const watch = <T extends object>(delegate: T, label: string, methods: (keyof T)[]): void => {
      for (const method of methods) {
        const original = (delegate[method] as (...a: unknown[]) => unknown).bind(delegate);
        jest.spyOn(delegate, method as never).mockImplementation(((...a: unknown[]) => {
          events.push(`${label}.${String(method)}`);
          return original(...a);
        }) as never);
      }
    };
    watch(prisma.teamMember, 'teamMember', ['findMany', 'findUnique', 'findFirst']);
    watch(prisma.team, 'team', ['findUnique', 'findFirst']);
    watch(prisma.teamComuna, 'teamComuna', ['findMany']);
    watch(prisma.comuna, 'comuna', ['findMany']);

    const res = await transfer();

    expect(res.status).toBe(200);
    expect(res.body.data.members).toHaveLength(2);
    expect(events).toContain('commit');
    // Antes del commit solo están las verificaciones previas (requireCaptain, destino);
    // después del commit, nada: la respuesta se armó con el `tx`.
    expect(events.slice(events.indexOf('commit') + 1)).toEqual([]);
    expect(events).not.toContain('teamMember.findMany');
    expect(events).not.toContain('teamComuna.findMany');
  });
});
