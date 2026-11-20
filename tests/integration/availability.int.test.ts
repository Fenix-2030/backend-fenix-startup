import request from 'supertest';
import * as availabilityRepository from '../../src/modules/availability/repository';
import { AVAILABILITY_WRITE_RATE_LIMIT } from '../../src/modules/availability/routes';
import { allCells, type AvailabilityCell } from '../../src/modules/availability/rules';
import { bearerFor, createIntegrationApp, describeIntegration, prisma, resetDatabase, type IntUser } from './helpers/db';

/**
 * SCRUM-224 · Disponibilidad semanal del jugador contra PostgreSQL real
 * (contrato de gestión deportiva §3). Cubre lo que el mock no puede:
 * - migración: tablas, PK, FKs en cascada y CHECK de día y franja;
 * - la SQL real de las dos lecturas (una sentencia = un snapshot);
 * - reemplazo atómico (rollback real) y PUT concurrentes del mismo usuario
 *   (queda el estado completo de UNO, nunca una mezcla, nunca 500);
 * - privacidad: solo miembros actuales, nombres solo para el capitán, sin correo.
 * El 503 por lock timeout vive en availability.lockTimeout.int.test.ts.
 */
interface Person extends IntUser {
  nombre: string;
}

interface SlotView {
  day: number;
  slot: string;
  count: number;
  members: { userId: string; name: string }[] | null;
}

interface SummaryView {
  membersTotal: number;
  membersAnswered: number;
  slots: SlotView[];
}

const MORNINGS: AvailabilityCell[] = [
  { day: 1, slot: 'manana' },
  { day: 2, slot: 'manana' },
  { day: 3, slot: 'manana' },
];
const WEEKEND: AvailabilityCell[] = [
  { day: 6, slot: 'tarde' },
  { day: 6, slot: 'noche' },
  { day: 7, slot: 'tarde' },
];

describeIntegration('Disponibilidad del jugador (SCRUM-224, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let captain: Person;
  let player: Person;
  let benchPlayer: Person;
  let outsider: Person;
  let teamId: string;

  async function createPerson(email: string, nombre: string): Promise<Person> {
    const user = await prisma.user.create({ data: { email, passwordHash: 'not-a-real-hash', nombre } });
    return { id: user.id, email: user.email, nombre: user.nombre };
  }

  async function createTeam(name: string, members: { user: Person; role: 'capitan' | 'jugador' }[]): Promise<string> {
    const team = await prisma.team.create({ data: { name, sport: 'futbol' } });
    // joinedAt explícito y creciente: el orden de `members` en el resumen es el de ingreso.
    const base = Date.parse('2026-11-01T12:00:00.000Z');
    await prisma.teamMember.createMany({
      data: members.map((member, index) => ({
        teamId: team.id,
        userId: member.user.id,
        role: member.role,
        joinedAt: new Date(base + index * 60_000),
      })),
    });
    return team.id;
  }

  beforeEach(async () => {
    await resetDatabase();
    // App nueva en cada test: el rate limit del PUT vive en memoria por instancia.
    app = createIntegrationApp();
    captain = await createPerson('carla@int.fenix.test', 'Carla Capitana');
    player = await createPerson('pedro@int.fenix.test', 'Pedro Jugador');
    benchPlayer = await createPerson('bruno@int.fenix.test', 'Bruno Banca');
    outsider = await createPerson('ana@int.fenix.test', 'Ana Ajena');
    teamId = await createTeam('Halcones', [
      { user: captain, role: 'capitan' },
      { user: player, role: 'jugador' },
      { user: benchPlayer, role: 'jugador' },
    ]);
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function getMine(user: IntUser): request.Test {
    return request(app).get('/api/users/me/availability').set('Authorization', bearerFor(user));
  }

  function putMine(user: IntUser, body: unknown): request.Test {
    return request(app)
      .put('/api/users/me/availability')
      .set('Authorization', bearerFor(user))
      .send(body as object);
  }

  function getSummary(user: IntUser, team: string = teamId): request.Test {
    return request(app).get(`/api/teams/${team}/availability`).set('Authorization', bearerFor(user));
  }

  async function storedCells(userId: string): Promise<AvailabilityCell[]> {
    const rows = await prisma.userAvailabilitySlot.findMany({ where: { userId }, select: { day: true, slot: true } });
    const order = ['manana', 'tarde', 'noche'];
    return rows
      .map((row) => ({ day: row.day, slot: row.slot as AvailabilityCell['slot'] }))
      .sort((a, b) => a.day - b.day || order.indexOf(a.slot) - order.indexOf(b.slot));
  }

  function storedHeader(userId: string): Promise<{ updatedAt: Date } | null> {
    return prisma.userAvailability.findUnique({ where: { userId }, select: { updatedAt: true } });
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

  function cellOf(summary: SummaryView, day: number, slot: string): SlotView {
    const found = summary.slots.find((cell) => cell.day === day && cell.slot === slot);
    if (!found) {
      throw new Error(`casilla ${day}/${slot} ausente en el resumen`);
    }
    return found;
  }

  describe('migración user_availability', () => {
    it('está registrada y aplicada; PK, FKs en cascada y CHECK existen', async () => {
      const rows = await prisma.$queryRaw<{ finished_at: Date | null }[]>`
        SELECT finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_user_availability'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].finished_at).not.toBeNull();

      const constraints = await prisma.$queryRaw<{ conname: string; contype: string; confdeltype: string }[]>`
        SELECT conname, contype::text AS contype, confdeltype::text AS confdeltype FROM pg_constraint
        WHERE conrelid IN ('user_availability'::regclass, 'user_availability_slots'::regclass)
        ORDER BY conname`;
      expect(constraints).toEqual([
        { conname: 'user_availability_pkey', contype: 'p', confdeltype: ' ' },
        { conname: 'user_availability_slots_day_check', contype: 'c', confdeltype: ' ' },
        { conname: 'user_availability_slots_pkey', contype: 'p', confdeltype: ' ' },
        { conname: 'user_availability_slots_slot_check', contype: 'c', confdeltype: ' ' },
        // 'c' = ON DELETE CASCADE
        { conname: 'user_availability_slots_userId_fkey', contype: 'f', confdeltype: 'c' },
        { conname: 'user_availability_userId_fkey', contype: 'f', confdeltype: 'c' },
      ]);
    });

    it('CHECK: la base rechaza día fuera de 1..7 y franja desconocida (23514); la PK, casillas repetidas (23505)', async () => {
      await prisma.userAvailability.create({ data: { userId: player.id, updatedAt: new Date() } });
      const insert = (day: number, slot: string): Promise<unknown> =>
        prisma.$executeRaw`INSERT INTO "user_availability_slots" ("userId", "day", "slot") VALUES (${player.id}, ${day}, ${slot})`;

      for (const day of [0, 8, -1, 100]) {
        expect(await sqlState(() => insert(day, 'manana'))).toBe('23514');
      }
      for (const slot of ['', 'Manana', 'mañana', 'madrugada', 'TARDE', ' noche']) {
        expect(await sqlState(() => insert(1, slot))).toBe('23514');
      }
      expect(await sqlState(() => insert(1, 'manana'))).toBe('sin error');
      expect(await sqlState(() => insert(7, 'noche'))).toBe('sin error');
      expect(await sqlState(() => insert(1, 'manana'))).toBe('23505');
      expect(await storedCells(player.id)).toEqual([
        { day: 1, slot: 'manana' },
        { day: 7, slot: 'noche' },
      ]);
    });

    it('no puede haber casillas sin cabecera (FK 23503) y borrar la cuenta borra su disponibilidad', async () => {
      expect(
        await sqlState(
          () =>
            prisma.$executeRaw`INSERT INTO "user_availability_slots" ("userId", "day", "slot") VALUES (${outsider.id}, 1, 'manana')`,
        ),
      ).toBe('23503');

      expect((await putMine(outsider, { slots: MORNINGS })).status).toBe(200);
      expect(await storedCells(outsider.id)).toHaveLength(3);
      await prisma.user.delete({ where: { id: outsider.id } });
      expect(await storedHeader(outsider.id)).toBeNull();
      expect(await storedCells(outsider.id)).toEqual([]);
    });
  });

  describe('GET y PUT /api/users/me/availability', () => {
    it('nunca la guardó → { slots: [], updatedAt: null } y no crea filas', async () => {
      const res = await getMine(player);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { slots: [], updatedAt: null } });
      expect(res.headers['cache-control']).toBe('no-store');
      expect(await storedHeader(player.id)).toBeNull();
    });

    it('PUT guarda y responde las casillas ordenadas; el GET devuelve exactamente lo mismo', async () => {
      const before = Date.now();
      const put = await putMine(player, {
        slots: [
          { day: 7, slot: 'noche' },
          { day: 1, slot: 'tarde' },
          { day: 1, slot: 'manana' },
          { day: 3, slot: 'noche' },
        ],
      });
      expect(put.status).toBe(200);
      expect(put.headers['cache-control']).toBe('no-store');
      expect(put.body.data.slots).toEqual([
        { day: 1, slot: 'manana' },
        { day: 1, slot: 'tarde' },
        { day: 3, slot: 'noche' },
        { day: 7, slot: 'noche' },
      ]);
      expect(Object.keys(put.body.data).sort()).toEqual(['slots', 'updatedAt']);
      const updatedAt = Date.parse(put.body.data.updatedAt);
      expect(put.body.data.updatedAt).toBe(new Date(updatedAt).toISOString());
      expect(updatedAt).toBeGreaterThanOrEqual(before);
      expect(updatedAt).toBeLessThanOrEqual(Date.now());

      const get = await getMine(player);
      expect(get.status).toBe(200);
      // La fecha leída con SQL cruda coincide al milisegundo con la que escribió el ORM (UTC).
      expect(get.body).toEqual(put.body);
      expect((await storedHeader(player.id))?.updatedAt.toISOString()).toBe(put.body.data.updatedAt);
      expect(await storedCells(player.id)).toEqual(put.body.data.slots);
    });

    it('PUT REEMPLAZA (no suma) y no toca la disponibilidad de otras personas', async () => {
      await putMine(captain, { slots: WEEKEND });
      await putMine(player, { slots: MORNINGS });

      const res = await putMine(player, { slots: [{ day: 5, slot: 'noche' }] });

      expect(res.status).toBe(200);
      expect(res.body.data.slots).toEqual([{ day: 5, slot: 'noche' }]);
      expect(await storedCells(player.id)).toEqual([{ day: 5, slot: 'noche' }]);
      expect(await storedCells(captain.id)).toEqual(WEEKEND);
      expect((await getMine(captain)).body.data.slots).toEqual(WEEKEND);
    });

    it('`slots: []` es válido: borra las casillas, deja la cabecera y cuenta como "respondió"', async () => {
      await putMine(player, { slots: MORNINGS });

      const res = await putMine(player, { slots: [] });

      expect(res.status).toBe(200);
      expect(res.body.data.slots).toEqual([]);
      expect(typeof res.body.data.updatedAt).toBe('string');
      expect(await storedCells(player.id)).toEqual([]);
      expect(await storedHeader(player.id)).not.toBeNull();
      expect((await getMine(player)).body.data).toEqual(res.body.data);

      const summary = (await getSummary(captain)).body.data as SummaryView;
      expect(summary.membersAnswered).toBe(1);
      expect(summary.slots.every((cell) => cell.count === 0)).toBe(true);
    });

    it('`slots: []` como PRIMER guardado también cuenta como "respondió"', async () => {
      const res = await putMine(benchPlayer, { slots: [] });
      expect(res.status).toBe(200);
      expect(res.body.data.updatedAt).not.toBeNull();
      expect(((await getSummary(player)).body.data as SummaryView).membersAnswered).toBe(1);
    });

    it('idempotente: el mismo body dos veces deja las mismas casillas; updatedAt no retrocede', async () => {
      const first = await putMine(player, { slots: WEEKEND });
      const second = await putMine(player, { slots: WEEKEND });

      expect([first.status, second.status]).toEqual([200, 200]);
      expect(second.body.data.slots).toEqual(first.body.data.slots);
      expect(Date.parse(second.body.data.updatedAt)).toBeGreaterThanOrEqual(Date.parse(first.body.data.updatedAt));
      expect(await storedCells(player.id)).toEqual(WEEKEND);
      expect(await prisma.userAvailability.count({ where: { userId: player.id } })).toBe(1);
    });

    it('acepta las 21 casillas', async () => {
      const res = await putMine(player, { slots: allCells() });
      expect(res.status).toBe(200);
      expect(res.body.data.slots).toEqual(allCells());
      expect(await storedCells(player.id)).toHaveLength(21);
    });

    it.each([
      ['día 0', { slots: [{ day: 0, slot: 'manana' }] }],
      ['día 8', { slots: [{ day: 8, slot: 'manana' }] }],
      ['día como texto', { slots: [{ day: '1', slot: 'manana' }] }],
      ['día decimal', { slots: [{ day: 1.5, slot: 'manana' }] }],
      ['franja desconocida', { slots: [{ day: 1, slot: 'madrugada' }] }],
      ['franja con mayúscula', { slots: [{ day: 1, slot: 'Manana' }] }],
      [
        'casilla repetida',
        {
          slots: [
            { day: 1, slot: 'manana' },
            { day: 1, slot: 'manana' },
          ],
        },
      ],
      ['más de 21', { slots: [...allCells(), { day: 1, slot: 'manana' }] }],
      ['clave extra en el body', { slots: [], userId: 'otro' }],
      ['clave extra en una casilla', { slots: [{ day: 1, slot: 'manana', note: 'x' }] }],
      ['sin slots', {}],
      ['slots null', { slots: null }],
    ])('PUT inválido (%s) → 400 y NADA cambia', async (_name, body) => {
      const saved = await putMine(player, { slots: MORNINGS });

      const res = await putMine(player, body);

      expect(res.status).toBe(400);
      expect(res.body.status).toBe('error');
      expect(res.body.message).toBe('Datos de disponibilidad inválidos');
      expect(res.body.errors.length).toBeGreaterThan(0);
      expect(await storedCells(player.id)).toEqual(MORNINGS);
      expect((await storedHeader(player.id))?.updatedAt.toISOString()).toBe(saved.body.data.updatedAt);
    });

    it('sin token → 401; token de una cuenta que ya no existe → 401 (GET y PUT), sin filas', async () => {
      const anonymousGet = await request(app).get('/api/users/me/availability');
      const anonymousPut = await request(app).put('/api/users/me/availability').send({ slots: MORNINGS });
      expect([anonymousGet.status, anonymousPut.status]).toEqual([401, 401]);

      const ghost = { id: 'cmghost0000000000000000000', email: 'ghost@int.fenix.test' };
      const get = await getMine(ghost);
      const put = await putMine(ghost, { slots: MORNINGS });
      expect([get.status, put.status]).toEqual([401, 401]);
      expect(put.body.message).toBe('Sesión inválida o expirada');
      expect(await prisma.userAvailability.count()).toBe(0);
      expect(await prisma.userAvailabilitySlot.count()).toBe(0);
    });

    it('query string desconocida → 400 en las tres rutas', async () => {
      const responses = await Promise.all([
        request(app).get('/api/users/me/availability?userId=x').set('Authorization', bearerFor(player)),
        request(app)
          .put('/api/users/me/availability?force=1')
          .set('Authorization', bearerFor(player))
          .send({ slots: MORNINGS }),
        request(app).get(`/api/teams/${teamId}/availability?week=1`).set('Authorization', bearerFor(captain)),
      ]);
      expect(responses.map((res) => res.status)).toEqual([400, 400, 400]);
      expect(responses.map((res) => res.body.errors[0].field)).toEqual(['userId', 'force', 'week']);
      expect(await storedHeader(player.id)).toBeNull();
    });

    it(`rate limit: el PUT número ${AVAILABILITY_WRITE_RATE_LIMIT + 1} del mismo usuario en un minuto → 429; otra persona sigue pudiendo`, async () => {
      for (let i = 0; i < AVAILABILITY_WRITE_RATE_LIMIT; i += 1) {
        expect((await putMine(player, { slots: [] })).status).toBe(200);
      }
      const blocked = await putMine(player, { slots: MORNINGS });
      expect(blocked.status).toBe(429);
      expect(blocked.body.status).toBe('error');
      expect(await storedCells(player.id)).toEqual([]);
      expect((await putMine(captain, { slots: MORNINGS })).status).toBe(200);
      expect((await getMine(player)).status).toBe(200); // el GET no se limita
    });
  });

  describe('reemplazo atómico y concurrencia', () => {
    it('si el alta de casillas falla a mitad de la transacción, se revierte todo (casillas y updatedAt previos intactos)', async () => {
      const saved = await putMine(player, { slots: MORNINGS });
      const real = availabilityRepository.replaceUserAvailability;
      const spy = jest
        .spyOn(availabilityRepository, 'replaceUserAvailability')
        .mockImplementation((tx, userId, slots, updatedAt) =>
          // Casilla imposible agregada DESPUÉS de la validación: la cabecera y el borrado ya
          // corrieron cuando el INSERT choca con el CHECK de la base (23514).
          real(tx, userId, [...slots, { day: 9, slot: 'manana' }], updatedAt),
        );
      try {
        const res = await putMine(player, { slots: WEEKEND });
        expect(res.status).toBe(500);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
      expect(await storedCells(player.id)).toEqual(MORNINGS);
      expect((await storedHeader(player.id))?.updatedAt.toISOString()).toBe(saved.body.data.updatedAt);
    });

    it('el PUT toma el lock de la fila del usuario: espera a quien lo tiene y después guarda (200, no 500)', async () => {
      await putMine(player, { slots: MORNINGS });
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => {
        locked = resolve;
      });
      let unlock!: () => void;
      const released = new Promise<void>((resolve) => {
        unlock = resolve;
      });
      // OTRA conexión retiene la fila del usuario (el mismo lock que toma un PUT en curso).
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe('SELECT "id" FROM "users" WHERE "id" = $1 FOR NO KEY UPDATE', player.id);
          locked();
          await released;
        },
        { timeout: 20_000 },
      );
      await lockTaken;
      let finished = false;
      const pending = putMine(player, { slots: WEEKEND }).then((res) => {
        finished = true;
        return res;
      });
      try {
        await new Promise((resolve) => setTimeout(resolve, 600));
        // Sigue esperando el lock (lock_timeout es de 4 s) y todavía no escribió nada visible.
        expect(finished).toBe(false);
        expect(await storedCells(player.id)).toEqual(MORNINGS);
      } finally {
        unlock();
        await holder;
      }
      const res = await pending;
      expect(res.status).toBe(200);
      expect(res.body.data.slots).toEqual(WEEKEND);
      expect(await storedCells(player.id)).toEqual(WEEKEND);
    });

    it('dos PUT concurrentes del mismo usuario: los dos 200 y queda el estado COMPLETO de uno (casillas y updatedAt), nunca la unión', async () => {
      for (let i = 0; i < 8; i += 1) {
        const results = await Promise.all([MORNINGS, WEEKEND].map((slots) => putMine(player, { slots })));

        expect(results.map((res) => res.status)).toEqual([200, 200]);
        expect(results[0].body.data.slots).toEqual(MORNINGS);
        expect(results[1].body.data.slots).toEqual(WEEKEND);
        const finalCells = await storedCells(player.id);
        const finalUpdatedAt = (await storedHeader(player.id))?.updatedAt.toISOString();
        const winner = results.find((res) => JSON.stringify(res.body.data.slots) === JSON.stringify(finalCells));
        expect(winner).toBeDefined();
        // La cabecera es la del MISMO guardado que dejó las casillas (no la del otro).
        expect(finalUpdatedAt).toBe(winner?.body.data.updatedAt);
        expect((await getMine(player)).body.data).toEqual(winner?.body.data);
      }
    });

    it('primer guardado en carrera (sin cabecera previa): 6 PUT a la vez → todos 200, una sola cabecera y un solo set', async () => {
      const sets: AvailabilityCell[][] = [1, 2, 3, 4, 5, 6].map((day) => [
        { day, slot: 'manana' },
        { day, slot: 'tarde' },
        { day, slot: 'noche' },
      ]);

      const results = await Promise.all(sets.map((slots) => putMine(benchPlayer, { slots })));

      expect(results.map((res) => res.status)).toEqual([200, 200, 200, 200, 200, 200]);
      expect(await prisma.userAvailability.count({ where: { userId: benchPlayer.id } })).toBe(1);
      const finalCells = await storedCells(benchPlayer.id);
      expect(sets).toContainEqual(finalCells);
    });

    it('PUT de disponibilidad y PUT de comunas del mismo usuario a la vez (mismo lock de usuario): los dos 200', async () => {
      for (let i = 0; i < 4; i += 1) {
        const [availability, comunas] = await Promise.all([
          putMine(player, { slots: i % 2 === 0 ? MORNINGS : WEEKEND }),
          request(app)
            .put('/api/users/me/comunas')
            .set('Authorization', bearerFor(player))
            .send({ comunaIds: i % 2 === 0 ? ['nunoa'] : ['macul', 'santiago'] }),
        ]);
        expect([availability.status, comunas.status]).toEqual([200, 200]);
      }
      expect(await storedCells(player.id)).toEqual(WEEKEND);
    });

    it('guardar mientras el capitán quita y vuelve a sumar miembros y otros leen el resumen: ningún 500 (sin deadlocks)', async () => {
      for (let i = 0; i < 5; i += 1) {
        const results = await Promise.all([
          putMine(player, { slots: i % 2 === 0 ? MORNINGS : WEEKEND }),
          putMine(benchPlayer, { slots: WEEKEND }),
          putMine(captain, { slots: allCells() }),
          request(app).delete(`/api/teams/${teamId}/members/${benchPlayer.id}`).set('Authorization', bearerFor(captain)),
          getSummary(captain),
          getSummary(player),
          getSummary(benchPlayer),
        ]);
        expect(results.map((res) => res.status).filter((status) => status >= 500)).toEqual([]);
        expect(results.slice(0, 3).map((res) => res.status)).toEqual([200, 200, 200]);
        expect(results[3].status).toBe(204);
        expect([200, 404]).toContain(results[6].status); // lo estaban quitando
        const readd = await request(app)
          .post(`/api/teams/${teamId}/members`)
          .set('Authorization', bearerFor(captain))
          .send({ email: benchPlayer.email });
        expect(readd.status).toBe(201);
      }
    });

    it('el resumen lee UN snapshot: mientras un jugador alterna entre dos sets, cada respuesta lo muestra con un set completo', async () => {
      await putMine(player, { slots: MORNINGS });
      const writes = (async () => {
        for (let i = 0; i < 14; i += 1) {
          const res = await putMine(player, { slots: i % 2 === 0 ? WEEKEND : MORNINGS });
          expect(res.status).toBe(200);
        }
      })();
      const reads: Promise<request.Response>[] = [];
      for (let i = 0; i < 30; i += 1) {
        reads.push(getSummary(captain));
        reads.push(getMine(player));
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const responses = await Promise.all(reads);
      await writes;

      const key = (cells: { day: number; slot: string }[]): string =>
        cells.map((cell) => `${cell.day}-${cell.slot}`).join(',');
      const allowed = [key(MORNINGS), key(WEEKEND)];
      for (const res of responses) {
        expect(res.status).toBe(200);
        if ('membersTotal' in res.body.data) {
          const summary = res.body.data as SummaryView;
          const mine = summary.slots.filter((cell) => cell.members?.some((member) => member.userId === player.id));
          expect(allowed).toContain(key(mine));
          expect(summary.membersAnswered).toBe(1);
          expect(summary.slots.reduce((sum, cell) => sum + cell.count, 0)).toBe(3);
        } else {
          expect(allowed).toContain(key(res.body.data.slots));
          expect(res.body.data.updatedAt).not.toBeNull();
        }
      }
    });
  });

  describe('GET /api/teams/:teamId/availability', () => {
    beforeEach(async () => {
      await putMine(captain, {
        slots: [
          { day: 1, slot: 'manana' },
          { day: 6, slot: 'tarde' },
        ],
      });
      await putMine(player, {
        slots: [
          { day: 6, slot: 'tarde' },
          { day: 7, slot: 'noche' },
        ],
      });
      // benchPlayer no responde.
    });

    it('capitán: las 21 casillas en orden, conteos, quiénes (solo userId y name, en orden de ingreso) y totales', async () => {
      const res = await getSummary(captain);

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const summary = res.body.data as SummaryView;
      expect(Object.keys(summary).sort()).toEqual(['membersAnswered', 'membersTotal', 'slots']);
      expect(summary.membersTotal).toBe(3);
      expect(summary.membersAnswered).toBe(2);
      expect(summary.slots.map((cell) => ({ day: cell.day, slot: cell.slot }))).toEqual(allCells());
      for (const cell of summary.slots) {
        expect(Object.keys(cell).sort()).toEqual(['count', 'day', 'members', 'slot']);
        expect(cell.members).not.toBeNull();
        expect(cell.count).toBe(cell.members?.length);
        for (const member of cell.members ?? []) {
          expect(Object.keys(member).sort()).toEqual(['name', 'userId']);
        }
      }
      expect(cellOf(summary, 1, 'manana')).toEqual({
        day: 1,
        slot: 'manana',
        count: 1,
        members: [{ userId: captain.id, name: 'Carla Capitana' }],
      });
      expect(cellOf(summary, 6, 'tarde')).toEqual({
        day: 6,
        slot: 'tarde',
        count: 2,
        members: [
          { userId: captain.id, name: 'Carla Capitana' },
          { userId: player.id, name: 'Pedro Jugador' },
        ],
      });
      expect(cellOf(summary, 7, 'noche').members).toEqual([{ userId: player.id, name: 'Pedro Jugador' }]);
      expect(cellOf(summary, 3, 'tarde')).toEqual({ day: 3, slot: 'tarde', count: 0, members: [] });
      expect(summary.slots.filter((cell) => cell.count > 0)).toHaveLength(3);
    });

    it('jugador: mismos conteos y totales, pero `members: null` en las 21 casillas (ni nombres ni ids)', async () => {
      const asCaptain = (await getSummary(captain)).body.data as SummaryView;

      const res = await getSummary(player);

      expect(res.status).toBe(200);
      const summary = res.body.data as SummaryView;
      expect(summary.membersTotal).toBe(3);
      expect(summary.membersAnswered).toBe(2);
      expect(summary.slots).toHaveLength(21);
      expect(summary.slots.every((cell) => cell.members === null)).toBe(true);
      expect(summary.slots.map((cell) => cell.count)).toEqual(asCaptain.slots.map((cell) => cell.count));
      const text = JSON.stringify(res.body);
      for (const person of [captain, player, benchPlayer]) {
        expect(text).not.toContain(person.id);
        expect(text).not.toContain(person.nombre);
      }
    });

    it('nunca sale un correo: ni al capitán ni al jugador', async () => {
      for (const viewer of [captain, player]) {
        const text = JSON.stringify((await getSummary(viewer)).body);
        expect(text).not.toContain('@');
        expect(text).not.toContain('email');
        for (const person of [captain, player, benchPlayer, outsider]) {
          expect(text).not.toContain(person.email);
        }
      }
    });

    it('quien no es miembro recibe el MISMO 404 que un equipo inexistente (y que GET /api/teams/:teamId)', async () => {
      const notMember = await getSummary(outsider);
      const missingTeam = await getSummary(outsider, 'cmnoexiste000000000000000');
      const missingForCaptain = await getSummary(captain, 'cmnoexiste000000000000000');
      const detail = await request(app).get(`/api/teams/${teamId}`).set('Authorization', bearerFor(outsider));

      expect(notMember.status).toBe(404);
      expect(notMember.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
      expect(missingTeam.status).toBe(404);
      expect(missingTeam.body).toEqual(notMember.body);
      expect(missingForCaptain.body).toEqual(notMember.body);
      expect(detail.status).toBe(404);
      expect(detail.body).toEqual(notMember.body);
    });

    it('sin token → 401; id de equipo con forma inválida → 400 (igual que /api/teams/:teamId)', async () => {
      const anonymous = await request(app).get(`/api/teams/${teamId}/availability`);
      expect(anonymous.status).toBe(401);

      const invalid = await getSummary(captain, 'id%20con%20espacios');
      expect(invalid.status).toBe(400);
      expect(invalid.body).toEqual({ status: 'error', message: 'El id del equipo es inválido' });
    });

    it('quien deja el equipo pierde el acceso y deja de contar en el mismo instante; su disponibilidad no se borra', async () => {
      const remove = await request(app)
        .delete(`/api/teams/${teamId}/members/${player.id}`)
        .set('Authorization', bearerFor(captain));
      expect(remove.status).toBe(204);

      expect((await getSummary(player)).status).toBe(404);
      const summary = (await getSummary(captain)).body.data as SummaryView;
      expect(summary.membersTotal).toBe(2);
      expect(summary.membersAnswered).toBe(1);
      expect(cellOf(summary, 6, 'tarde').members).toEqual([{ userId: captain.id, name: 'Carla Capitana' }]);
      expect(cellOf(summary, 7, 'noche')).toMatchObject({ count: 0, members: [] });
      expect(JSON.stringify(summary)).not.toContain(player.id);
      // Sigue siendo SU dato: lo conserva y lo ve solo ella.
      expect((await getMine(player)).body.data.slots).toHaveLength(2);
    });

    it('la disponibilidad es por persona: se ve en todos SUS equipos y en ningún otro', async () => {
      const otherCaptain = await createPerson('olga@int.fenix.test', 'Olga Otra');
      const otherTeamId = await createTeam('Cóndores', [
        { user: otherCaptain, role: 'capitan' },
        { user: player, role: 'jugador' },
      ]);
      const unrelatedTeamId = await createTeam('Pumas', [{ user: outsider, role: 'capitan' }]);

      const other = (await getSummary(otherCaptain, otherTeamId)).body.data as SummaryView;
      expect(other.membersTotal).toBe(2);
      expect(other.membersAnswered).toBe(1);
      expect(cellOf(other, 7, 'noche').members).toEqual([{ userId: player.id, name: 'Pedro Jugador' }]);
      // La capitana del primer equipo no está en Cóndores: no aparece ni cuenta ahí.
      expect(cellOf(other, 1, 'manana').count).toBe(0);
      expect(JSON.stringify(other)).not.toContain(captain.id);

      const unrelated = (await getSummary(outsider, unrelatedTeamId)).body.data as SummaryView;
      expect(unrelated.membersTotal).toBe(1);
      expect(unrelated.membersAnswered).toBe(0);
      expect(unrelated.slots.every((cell) => cell.count === 0)).toBe(true);
      // Capitana de OTRO equipo: sigue siendo ajena a Halcones.
      expect((await getSummary(otherCaptain, teamId)).status).toBe(404);
      expect((await getSummary(outsider, otherTeamId)).status).toBe(404);
    });

    it('equipo archivado: responde lo mismo que hoy GET /api/teams/:teamId (miembro y ajeno)', async () => {
      const archive = await request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearerFor(captain));
      expect(archive.status).toBe(204);

      for (const viewer of [captain, player, outsider]) {
        const detail = await request(app).get(`/api/teams/${teamId}`).set('Authorization', bearerFor(viewer));
        const summary = await getSummary(viewer);
        expect(summary.status).toBe(detail.status);
      }
      // Hoy: los miembros siguen viendo un equipo archivado.
      const asCaptain = await getSummary(captain);
      expect(asCaptain.status).toBe(200);
      expect((asCaptain.body.data as SummaryView).membersTotal).toBe(3);
      expect((await getSummary(outsider)).status).toBe(404);
    });

    it('transferir la capitanía cambia quién ve los nombres desde el request siguiente', async () => {
      const transfer = await request(app)
        .patch(`/api/teams/${teamId}/members/${player.id}`)
        .set('Authorization', bearerFor(captain))
        .send({ role: 'capitan' });
      expect(transfer.status).toBe(200);

      const exCaptain = (await getSummary(captain)).body.data as SummaryView;
      const newCaptain = (await getSummary(player)).body.data as SummaryView;
      expect(exCaptain.slots.every((cell) => cell.members === null)).toBe(true);
      expect(cellOf(newCaptain, 6, 'tarde').members).toEqual([
        { userId: captain.id, name: 'Carla Capitana' },
        { userId: player.id, name: 'Pedro Jugador' },
      ]);
    });

    it('equipo sin respuestas: 21 casillas en cero y membersAnswered 0', async () => {
      const lonelyTeamId = await createTeam('Solos', [{ user: outsider, role: 'capitan' }]);
      const res = await getSummary(outsider, lonelyTeamId);
      expect(res.status).toBe(200);
      expect(res.body.data.membersTotal).toBe(1);
      expect(res.body.data.membersAnswered).toBe(0);
      expect(res.body.data.slots).toEqual(allCells().map((cell) => ({ ...cell, count: 0, members: [] })));
    });
  });
});
