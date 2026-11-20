import { prisma } from '../../../src/config/prisma';
import {
  buildTeamAvailabilityQuery,
  buildUserAvailabilityQuery,
  readTeamAvailability,
  readUserAvailability,
  replaceUserAvailability,
} from '../../../src/modules/availability/repository';

/**
 * SCRUM-224 · Forma de la SQL (parametrizada, una sentencia por lectura, sin
 * correo) y mapeo de filas. La semántica real se prueba contra PostgreSQL en
 * tests/integration/availability.int.test.ts.
 */
describe('availability repository (SCRUM-224)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('SQL', () => {
    it('disponibilidad propia: parte de users (distingue "no existe" de "nunca guardó") y parametriza el id', () => {
      const evil = `x'; DROP TABLE "users"; --`;
      const query = buildUserAvailabilityQuery(evil);

      expect(query.text).toContain('FROM "users" u');
      expect(query.text).toContain('LEFT JOIN "user_availability" a ON a."userId" = u."id"');
      expect(query.text).toContain('LEFT JOIN "user_availability_slots" s ON s."userId" = a."userId"');
      expect(query.text).toMatch(/WHERE u\."id" = \$1$/);
      expect(query.text).not.toContain('DROP TABLE');
      expect(query.values).toEqual([evil]);
    });

    it('resumen del equipo: miembros ACTUALES (TeamMember), orden de ingreso, sin correo y parametrizado', () => {
      const evil = `t'; DROP TABLE "Team"; --`;
      const query = buildTeamAvailabilityQuery(evil);

      expect(query.text).toContain('FROM "TeamMember" tm');
      expect(query.text).toContain('JOIN "users" u ON u."id" = tm."userId"');
      expect(query.text).toContain('LEFT JOIN "user_availability" a ON a."userId" = tm."userId"');
      expect(query.text).toContain('(a."userId" IS NOT NULL) AS "answered"');
      expect(query.text).toContain('WHERE tm."teamId" = $1');
      expect(query.text).toMatch(/ORDER BY tm\."joinedAt" ASC, tm\."userId" COLLATE "C" ASC$/);
      expect(query.text).not.toContain('DROP TABLE');
      expect(query.values).toEqual([evil]);
    });

    it.each([
      ['propia', buildUserAvailabilityQuery('u1').text],
      ['equipo', buildTeamAvailabilityQuery('t1').text],
    ])('la consulta %s no lee correo ni otros datos de la cuenta, ni toma locks', (_name, text) => {
      expect(text).not.toMatch(/email|passwordHash|googleSub/i);
      expect(text).not.toMatch(/SELECT \*/);
      expect(text).not.toMatch(/FOR (NO KEY )?(UPDATE|SHARE)/);
      // Una sola sentencia: un único snapshot.
      expect(text.match(/\bSELECT\b/g)).toHaveLength(1);
      expect(text).not.toContain(';');
    });
  });

  describe('readUserAvailability', () => {
    it('sin filas → null (el usuario no existe)', async () => {
      const spy = jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([] as never);
      expect(await readUserAvailability('ghost')).toBeNull();
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('una fila con todo NULL → existe y nunca guardó', async () => {
      jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([{ updatedAt: null, day: null, slot: null }] as never);
      expect(await readUserAvailability('u1')).toEqual({ updatedAt: null, slots: [] });
    });

    it('cabecera sin casillas → guardó una lista vacía', async () => {
      const updatedAt = new Date('2026-11-18T12:00:00.000Z');
      jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([{ updatedAt, day: null, slot: null }] as never);
      expect(await readUserAvailability('u1')).toEqual({ updatedAt, slots: [] });
    });

    it('una fila por casilla → casillas (día normalizado a número) y la fecha de la cabecera', async () => {
      const updatedAt = new Date('2026-11-18T12:00:00.000Z');
      jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([
        { updatedAt, day: 3, slot: 'noche' },
        { updatedAt, day: BigInt(1), slot: 'manana' },
      ] as never);
      expect(await readUserAvailability('u1')).toEqual({
        updatedAt,
        slots: [
          { day: 3, slot: 'noche' },
          { day: 1, slot: 'manana' },
        ],
      });
    });

    it('una casilla fuera de dominio (imposible con los CHECK) se descarta', async () => {
      const updatedAt = new Date('2026-11-18T12:00:00.000Z');
      jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([
        { updatedAt, day: 9, slot: 'manana' },
        { updatedAt, day: 2, slot: 'siesta' },
        { updatedAt, day: 2, slot: 'tarde' },
      ] as never);
      expect((await readUserAvailability('u1'))?.slots).toEqual([{ day: 2, slot: 'tarde' }]);
    });
  });

  describe('readTeamAvailability', () => {
    it('agrupa las filas por persona conservando el orden de la consulta', async () => {
      jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([
        { userId: 'u-cap', role: 'capitan', name: 'Carla', answered: true, day: 6, slot: 'tarde' },
        { userId: 'u-cap', role: 'capitan', name: 'Carla', answered: true, day: 1, slot: 'manana' },
        { userId: 'u-vac', role: 'jugador', name: 'Vale', answered: true, day: null, slot: null },
        { userId: 'u-nun', role: 'jugador', name: 'Nico', answered: false, day: null, slot: null },
        { userId: 'u-ped', role: 'jugador', name: 'Pedro', answered: true, day: 6, slot: 'tarde' },
      ] as never);

      expect(await readTeamAvailability('t1')).toEqual([
        {
          userId: 'u-cap',
          role: 'capitan',
          name: 'Carla',
          answered: true,
          slots: [
            { day: 6, slot: 'tarde' },
            { day: 1, slot: 'manana' },
          ],
        },
        { userId: 'u-vac', role: 'jugador', name: 'Vale', answered: true, slots: [] },
        { userId: 'u-nun', role: 'jugador', name: 'Nico', answered: false, slots: [] },
        { userId: 'u-ped', role: 'jugador', name: 'Pedro', answered: true, slots: [{ day: 6, slot: 'tarde' }] },
      ]);
    });

    it('equipo inexistente o sin miembros → []', async () => {
      jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([] as never);
      expect(await readTeamAvailability('nope')).toEqual([]);
    });

    it('`answered` solo es true con un booleano true', async () => {
      jest.spyOn(prisma, '$queryRaw').mockResolvedValueOnce([
        { userId: 'u1', role: 'jugador', name: 'Ana', answered: null, day: null, slot: null },
      ] as never);
      expect((await readTeamAvailability('t1'))[0].answered).toBe(false);
    });
  });

  describe('replaceUserAvailability', () => {
    function fakeTx() {
      const calls: string[] = [];
      const tx = {
        userAvailability: {
          upsert: jest.fn(async () => {
            calls.push('upsert');
            return { userId: 'u1' };
          }),
        },
        userAvailabilitySlot: {
          deleteMany: jest.fn(async () => {
            calls.push('deleteMany');
            return { count: 0 };
          }),
          createMany: jest.fn(async () => {
            calls.push('createMany');
            return { count: 0 };
          }),
        },
      };
      return { tx, calls };
    }
    type TxArg = Parameters<typeof replaceUserAvailability>[0];

    it('cabecera (upsert con la fecha) → borra las casillas del usuario → inserta las nuevas, en ese orden', async () => {
      const { tx, calls } = fakeTx();
      const updatedAt = new Date('2026-11-18T12:00:00.000Z');

      await replaceUserAvailability(
        tx as unknown as TxArg,
        'u1',
        [
          { day: 1, slot: 'manana' },
          { day: 7, slot: 'noche' },
        ],
        updatedAt,
      );

      expect(calls).toEqual(['upsert', 'deleteMany', 'createMany']);
      expect(tx.userAvailability.upsert).toHaveBeenCalledWith({
        where: { userId: 'u1' },
        create: { userId: 'u1', updatedAt },
        update: { updatedAt },
        select: { userId: true },
      });
      expect(tx.userAvailabilitySlot.deleteMany).toHaveBeenCalledWith({ where: { userId: 'u1' } });
      expect(tx.userAvailabilitySlot.createMany).toHaveBeenCalledWith({
        data: [
          { userId: 'u1', day: 1, slot: 'manana' },
          { userId: 'u1', day: 7, slot: 'noche' },
        ],
      });
    });

    it('lista vacía: igual escribe la cabecera ("respondió") y borra, pero no inserta casillas', async () => {
      const { tx, calls } = fakeTx();
      await replaceUserAvailability(tx as unknown as TxArg, 'u1', [], new Date());
      expect(calls).toEqual(['upsert', 'deleteMany']);
      expect(tx.userAvailabilitySlot.createMany).not.toHaveBeenCalled();
    });

    it('solo se escriben day y slot de cada casilla (nada más viaja a la base)', async () => {
      const { tx } = fakeTx();
      const dirty = [{ day: 2, slot: 'tarde', extra: 'x' }] as unknown as Parameters<typeof replaceUserAvailability>[2];
      await replaceUserAvailability(tx as unknown as TxArg, 'u1', dirty, new Date());
      expect(tx.userAvailabilitySlot.createMany).toHaveBeenCalledWith({ data: [{ userId: 'u1', day: 2, slot: 'tarde' }] });
    });
  });
});
