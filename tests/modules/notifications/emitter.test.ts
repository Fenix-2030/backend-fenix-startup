import {
  NOTIFICATION_CATEGORY_BY_TYPE,
  NOTIFICATION_TYPES,
  notify,
  notifyMany,
  notifyTeamCaptain,
  retractCheer,
  type NotificationType,
  type NotifyTx,
} from '../../../src/modules/notifications/emitter';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-195 · servicio de emisión con un `tx` falso (jest.fn). La agrupación
 * real de "¡Vamos!", la concurrencia y el rollback se prueban contra Postgres
 * en tests/integration/notifications.int.test.ts.
 */
const NOW = new Date('2026-11-16T15:00:00.000Z');

function fakeTx(overrides: { post?: boolean; cheers?: number; existing?: { id: string } | null; latest?: string | null } = {}) {
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue(overrides.post === false ? [] : [{ id: 'p1' }]),
    notification: {
      create: jest.fn().mockResolvedValue({ id: 'n-new' }),
      createMany: jest.fn().mockImplementation(async (args: { data: unknown[] }) => ({ count: args.data.length })),
      findFirst: jest.fn().mockResolvedValue(overrides.existing ?? null),
      update: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    postCheer: {
      count: jest.fn().mockResolvedValue(overrides.cheers ?? 1),
      findFirst: jest.fn().mockResolvedValue(overrides.latest === null ? null : { userId: overrides.latest ?? 'u-last' }),
    },
    teamMember: { findFirst: jest.fn().mockResolvedValue({ userId: 'cap' }) },
  };
  return { tx, asTx: tx as unknown as NotifyTx };
}

describe('notify (SCRUM-195)', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.spyOn(clock, 'now').mockReturnValue(NOW);
  });

  it('los 9 tipos del contrato de SCRUM-192 y los 2 de la convocatoria (SCRUM-226) tienen su categoría', () => {
    expect(NOTIFICATION_CATEGORY_BY_TYPE).toEqual({
      CHALLENGE_RECEIVED: 'partidos',
      CHALLENGE_ACCEPTED: 'partidos',
      CHALLENGE_DECLINED: 'partidos',
      RESULT_PENDING: 'partidos',
      RESULT_CONFIRMED: 'partidos',
      RESULT_DISPUTED: 'partidos',
      POST_COMMENT: 'muro',
      POST_CHEER: 'muro',
      TEAM_MEMBER_JOINED: 'equipo',
      MATCH_CALLUP: 'partidos',
      MATCH_CALLUP_DECLINED: 'partidos',
    });
    expect(NOTIFICATION_TYPES).toHaveLength(11);
  });

  it.each(NOTIFICATION_TYPES.filter((t) => t !== 'POST_CHEER'))('%s: crea UNA fila con la categoría derivada y las entidades dadas', async (type) => {
    const { tx, asTx } = fakeTx();
    const out = await notify(asTx, { userId: 'dest', type, actorId: 'actor', matchId: 'm1', teamId: 't1' });
    expect(out).toEqual({ id: 'n-new' });
    expect(tx.notification.create).toHaveBeenCalledTimes(1);
    expect(tx.notification.create).toHaveBeenCalledWith({
      data: {
        userId: 'dest',
        type,
        category: NOTIFICATION_CATEGORY_BY_TYPE[type],
        actorId: 'actor',
        teamId: 't1',
        matchId: 'm1',
        postId: null,
        commentId: null,
      },
      select: { id: true },
    });
  });

  it('sin actor (RESULT_PENDING) → actorId null; entidades omitidas → null', async () => {
    const { tx, asTx } = fakeTx();
    await notify(asTx, { userId: 'dest', type: 'RESULT_PENDING' });
    expect(tx.notification.create.mock.calls[0][0].data).toEqual({
      userId: 'dest',
      type: 'RESULT_PENDING',
      category: 'partidos',
      actorId: null,
      teamId: null,
      matchId: null,
      postId: null,
      commentId: null,
    });
  });

  it.each(NOTIFICATION_TYPES)('%s: nunca se notifica al propio actor (no escribe ni lee)', async (type) => {
    const { tx, asTx } = fakeTx();
    expect(await notify(asTx, { userId: 'yo', type, actorId: 'yo', postId: 'p1' })).toBeNull();
    expect(tx.notification.create).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('tipo desconocido → lanza (la transacción del evento hace rollback)', async () => {
    const { tx, asTx } = fakeTx();
    await expect(notify(asTx, { userId: 'dest', type: 'OTRO' as NotificationType })).rejects.toThrow('no soportado');
    expect(tx.notification.create).not.toHaveBeenCalled();
  });

  it('un error de la base se propaga', async () => {
    const { tx, asTx } = fakeTx();
    tx.notification.create.mockRejectedValue(new Error('db'));
    await expect(notify(asTx, { userId: 'dest', type: 'POST_COMMENT', actorId: 'a' })).rejects.toThrow('db');
  });

  describe('POST_CHEER agrupada', () => {
    it('requiere postId y actorId', async () => {
      const { asTx } = fakeTx();
      await expect(notify(asTx, { userId: 'autora', type: 'POST_CHEER', actorId: 'a' })).rejects.toThrow('requiere postId');
      await expect(notify(asTx, { userId: 'autora', type: 'POST_CHEER', postId: 'p1' })).rejects.toThrow('requiere postId');
    });

    it('bloquea la publicación ANTES de recontar; publicación inexistente → null sin escribir', async () => {
      const { tx, asTx } = fakeTx({ post: false });
      expect(await notify(asTx, { userId: 'autora', type: 'POST_CHEER', actorId: 'a', postId: 'p1' })).toBeNull();
      const sql = tx.$queryRaw.mock.calls[0][0] as { text: string; values: unknown[] };
      expect(sql.text).toBe('SELECT "id" FROM "posts" WHERE "id" = $1 FOR NO KEY UPDATE');
      expect(sql.values).toEqual(['p1']);
      expect(tx.postCheer.count).not.toHaveBeenCalled();
      expect(tx.notification.create).not.toHaveBeenCalled();
    });

    it('primera vez: crea la fila con el recuento (sin contar al destinatario) y el actor', async () => {
      const { tx, asTx } = fakeTx({ cheers: 1 });
      expect(await notify(asTx, { userId: 'autora', type: 'POST_CHEER', actorId: 'a', postId: 'p1' })).toEqual({ id: 'n-new' });
      expect(tx.postCheer.count).toHaveBeenCalledWith({ where: { postId: 'p1', userId: { not: 'autora' } } });
      expect(tx.notification.findFirst).toHaveBeenCalledWith({
        where: { userId: 'autora', postId: 'p1', type: 'POST_CHEER' },
        select: { id: true },
      });
      expect(tx.notification.create).toHaveBeenCalledWith({
        data: {
          actorId: 'a',
          actorCount: 1,
          readAt: null,
          createdAt: NOW,
          userId: 'autora',
          type: 'POST_CHEER',
          category: 'muro',
          postId: 'p1',
        },
        select: { id: true },
      });
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.postCheer.count.mock.invocationCallOrder[0]);
    });

    it('ya existe: se actualiza la MISMA fila (contador, último actor, sin leer, arriba) y no se crea otra', async () => {
      const { tx, asTx } = fakeTx({ cheers: 7, existing: { id: 'n1' } });
      expect(await notify(asTx, { userId: 'autora', type: 'POST_CHEER', actorId: 'camila', postId: 'p1' })).toEqual({ id: 'n1' });
      expect(tx.notification.update).toHaveBeenCalledWith({
        where: { id: 'n1' },
        data: { actorId: 'camila', actorCount: 7, readAt: null, createdAt: NOW },
      });
      expect(tx.notification.create).not.toHaveBeenCalled();
    });

    it('recuento en cero al notificar (el cheer ya no está): no crea y borra la que hubiera', async () => {
      const { tx, asTx } = fakeTx({ cheers: 0, existing: { id: 'n1' } });
      expect(await notify(asTx, { userId: 'autora', type: 'POST_CHEER', actorId: 'a', postId: 'p1' })).toBeNull();
      expect(tx.notification.deleteMany).toHaveBeenCalledWith({ where: { id: 'n1' } });
      expect(tx.notification.create).not.toHaveBeenCalled();
    });
  });

  describe('retractCheer', () => {
    it('quedan otros: corrige contador y último actor SIN tocar readAt ni createdAt', async () => {
      const { tx, asTx } = fakeTx({ cheers: 2, existing: { id: 'n1' }, latest: 'vecino' });
      await retractCheer(asTx, { userId: 'autora', postId: 'p1' });
      expect(tx.postCheer.findFirst).toHaveBeenCalledWith({
        where: { postId: 'p1', userId: { not: 'autora' } },
        orderBy: [{ createdAt: 'desc' }, { userId: 'desc' }],
        select: { userId: true },
      });
      expect(tx.notification.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { actorCount: 2, actorId: 'vecino' } });
    });

    it('no queda ninguno: borra la notificación (nunca contador 0 ni negativo)', async () => {
      const { tx, asTx } = fakeTx({ cheers: 0, existing: { id: 'n1' } });
      await retractCheer(asTx, { userId: 'autora', postId: 'p1' });
      expect(tx.notification.deleteMany).toHaveBeenCalledWith({ where: { id: 'n1' } });
      expect(tx.notification.update).not.toHaveBeenCalled();
    });

    it('sin notificación previa: no crea ni actualiza nada (con o sin cheers restantes)', async () => {
      for (const cheers of [0, 3]) {
        const { tx, asTx } = fakeTx({ cheers, existing: null });
        await retractCheer(asTx, { userId: 'autora', postId: 'p1' });
        expect(tx.notification.create).not.toHaveBeenCalled();
        expect(tx.notification.update).not.toHaveBeenCalled();
        expect(tx.notification.deleteMany).not.toHaveBeenCalled();
      }
    });

    it('carrera rara: quedan cheers pero no se encuentra el último → actor null', async () => {
      const { tx, asTx } = fakeTx({ cheers: 1, existing: { id: 'n1' }, latest: null });
      await retractCheer(asTx, { userId: 'autora', postId: 'p1' });
      expect(tx.notification.update).toHaveBeenCalledWith({ where: { id: 'n1' }, data: { actorCount: 1, actorId: null } });
    });
  });

  describe('notifyMany (SCRUM-226)', () => {
    const callup = (userId: string, actorId: string | null = 'cap'): Parameters<typeof notifyMany>[1][number] => ({
      userId,
      type: 'MATCH_CALLUP',
      actorId,
      matchId: 'm1',
      teamId: null,
    });

    it('UN solo INSERT con una fila por destinatario, categoría derivada y entidades', async () => {
      const { tx, asTx } = fakeTx();
      expect(await notifyMany(asTx, [callup('j1'), callup('j2', null)])).toBe(2);
      expect(tx.notification.createMany).toHaveBeenCalledTimes(1);
      expect(tx.notification.createMany).toHaveBeenCalledWith({
        data: [
          { userId: 'j1', type: 'MATCH_CALLUP', category: 'partidos', actorId: 'cap', teamId: null, matchId: 'm1', postId: null, commentId: null },
          { userId: 'j2', type: 'MATCH_CALLUP', category: 'partidos', actorId: null, teamId: null, matchId: 'm1', postId: null, commentId: null },
        ],
      });
      expect(tx.notification.create).not.toHaveBeenCalled();
    });

    it('nunca al propio actor; un aviso repetido se crea una sola vez; el mismo usuario por OTRO partido sí', async () => {
      const { tx, asTx } = fakeTx();
      const otherMatch = { ...callup('j1'), matchId: 'm2' };
      expect(await notifyMany(asTx, [callup('cap'), callup('j1'), callup('j1'), otherMatch])).toBe(2);
      const rows = tx.notification.createMany.mock.calls[0][0].data as { userId: string; matchId: string }[];
      expect(rows.map((row) => [row.userId, row.matchId])).toEqual([
        ['j1', 'm1'],
        ['j1', 'm2'],
      ]);
    });

    it('lista vacía, o solo el actor → 0 sin tocar la base', async () => {
      const { tx, asTx } = fakeTx();
      expect(await notifyMany(asTx, [])).toBe(0);
      expect(await notifyMany(asTx, [callup('cap')])).toBe(0);
      expect(tx.notification.createMany).not.toHaveBeenCalled();
    });

    it('tipo desconocido o POST_CHEER (agrupada) → lanza sin escribir', async () => {
      const { tx, asTx } = fakeTx();
      await expect(notifyMany(asTx, [{ userId: 'd', type: 'OTRO' as NotificationType }])).rejects.toThrow('no soportado');
      await expect(notifyMany(asTx, [callup('j1'), { userId: 'd', type: 'POST_CHEER', actorId: 'a', postId: 'p1' }])).rejects.toThrow(
        'no soportado',
      );
      expect(tx.notification.createMany).not.toHaveBeenCalled();
    });

    it('un error de la base se propaga', async () => {
      const { tx, asTx } = fakeTx();
      tx.notification.createMany.mockRejectedValue(new Error('db'));
      await expect(notifyMany(asTx, [callup('j1')])).rejects.toThrow('db');
    });
  });

  describe('notifyTeamCaptain', () => {
    it('notifica al capitán actual del equipo', async () => {
      const { tx, asTx } = fakeTx();
      const out = await notifyTeamCaptain(asTx, 't1', { type: 'TEAM_MEMBER_JOINED', actorId: 'nuevo', teamId: 't1' });
      expect(out).toEqual({ id: 'n-new' });
      expect(tx.teamMember.findFirst).toHaveBeenCalledWith({ where: { teamId: 't1', role: 'capitan' }, select: { userId: true } });
      expect(tx.notification.create.mock.calls[0][0].data).toMatchObject({ userId: 'cap', type: 'TEAM_MEMBER_JOINED', category: 'equipo', actorId: 'nuevo', teamId: 't1' });
    });

    it('equipo sin capitán → null; capitán que es el actor → null', async () => {
      const { tx, asTx } = fakeTx();
      tx.teamMember.findFirst.mockResolvedValueOnce(null);
      expect(await notifyTeamCaptain(asTx, 't1', { type: 'TEAM_MEMBER_JOINED', actorId: 'nuevo' })).toBeNull();
      expect(await notifyTeamCaptain(asTx, 't1', { type: 'TEAM_MEMBER_JOINED', actorId: 'cap' })).toBeNull();
      expect(tx.notification.create).not.toHaveBeenCalled();
    });
  });
});
