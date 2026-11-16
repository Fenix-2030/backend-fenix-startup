import request from 'supertest';
import { prisma } from '../../../src/config/prisma';
import {
  NOTIFICATIONS_MARK_RATE_LIMIT,
  NOTIFICATIONS_READ_RATE_LIMIT,
} from '../../../src/modules/notifications/routes';
import { excerpt, notificationViewSelect, toNotificationView, type NotificationRow } from '../../../src/modules/notifications/serialization';
import {
  CATEGORY_ERROR,
  IDS_ERROR,
  READ_BODY_ERROR,
  UNKNOWN_FIELD_ERROR,
  validateListQuery,
  validateMarkRead,
} from '../../../src/modules/notifications/validation';
import { decodeCursor, encodeCursor } from '../../../src/modules/posts/validation';
import { clock } from '../../../src/utils/clock';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

/**
 * SCRUM-195 · endpoints de notificaciones con Prisma stubbeado. Las consultas
 * reales (cursor, groupBy, visibilidad, autorización entre usuarios) se prueban
 * contra Postgres en tests/integration/notifications.int.test.ts.
 */
const CREATED_AT = new Date('2026-11-16T12:00:00.000Z');

function row(overrides: Partial<NotificationRow> = {}): NotificationRow {
  return {
    id: 'n1',
    type: 'POST_COMMENT',
    category: 'muro',
    readAt: null,
    createdAt: CREATED_AT,
    actorCount: 1,
    actor: { nombre: 'Camila' },
    team: null,
    match: null,
    post: { id: 'p1', body: 'pichanga?', comuna: { users: [{ userId: 'yo' }] }, team: null },
    comment: { id: 'c1', body: 'voy' },
    ...overrides,
  };
}

const matchRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'm1',
  ownerId: 'otro',
  startAt: new Date('2027-03-06T18:00:00.000Z'),
  venue: { name: 'Cancha 1' },
  teams: [
    { side: 'rival', team: { name: 'B', members: [{ userId: 'yo' }] } },
    { side: 'proponente', team: { name: 'A', members: [] } },
  ],
  ...overrides,
});

describe('Notificaciones (SCRUM-195)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    jest.restoreAllMocks();
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo');
  });

  describe('validación', () => {
    it('listado: defaults, category y "todas"; desconocidos, repetidos y valores inválidos → error', () => {
      expect(validateListQuery({})).toEqual({ errors: [], value: { category: null, limit: 20, cursor: null } });
      expect(validateListQuery({ category: 'todas', limit: '5' }).value).toEqual({ category: null, limit: 5, cursor: null });
      expect(validateListQuery({ category: 'equipo' }).value?.category).toBe('equipo');
      expect(validateListQuery({ category: 'otra' }).errors).toEqual([{ field: 'category', message: CATEGORY_ERROR }]);
      expect(validateListQuery({ category: ['muro', 'equipo'] }).value).toBeNull();
      expect(validateListQuery({ userId: 'x' }).value).toBeNull();
      expect(validateListQuery({ limit: '51' }).value).toBeNull();
      expect(validateListQuery({ category: 'muro', cursor: '###' }).errors).toHaveLength(1);
    });

    it('marcar leídas: sin body o {} → todas; ids válidos sin duplicados; [] → ninguna', () => {
      expect(validateMarkRead(undefined)).toEqual({ errors: [], value: { ids: null } });
      expect(validateMarkRead(null).value).toEqual({ ids: null });
      expect(validateMarkRead({}).value).toEqual({ ids: null });
      expect(validateMarkRead({ ids: ['a', 'b', 'a'] }).value).toEqual({ ids: ['a', 'b'] });
      expect(validateMarkRead({ ids: [] }).value).toEqual({ ids: [] });
    });

    it('marcar leídas: body no-objeto, claves desconocidas e ids inválidos → error', () => {
      expect(validateMarkRead('x').errors).toEqual([{ field: 'body', message: READ_BODY_ERROR }]);
      expect(validateMarkRead(['a']).value).toBeNull();
      expect(validateMarkRead({ all: true }).errors).toEqual([{ field: 'all', message: UNKNOWN_FIELD_ERROR }]);
      for (const ids of ['a', [1], ['a b'], [''], Array(101).fill('a')]) {
        expect(validateMarkRead({ ids }).errors).toEqual([{ field: 'ids', message: IDS_ERROR }]);
      }
    });
  });

  describe('serialización', () => {
    it('shape exacto del contrato; de terceros solo el nombre visible', () => {
      expect(toNotificationView(row(), 'yo')).toEqual({
        id: 'n1',
        type: 'POST_COMMENT',
        category: 'muro',
        read: false,
        createdAt: '2026-11-16T12:00:00.000Z',
        actor: { name: 'Camila' },
        actorCount: 1,
        team: null,
        match: null,
        post: { id: 'p1', excerpt: 'pichanga?' },
        comment: { id: 'c1', excerpt: 'voy' },
      });
      // El select no pide email ni id del actor.
      expect(notificationViewSelect('yo').actor).toEqual({ select: { nombre: true } });
    });

    it('read, actor null, team y match (proponente = home); lados faltantes → ""', () => {
      const view = toNotificationView(
        row({
          type: 'CHALLENGE_RECEIVED',
          category: 'partidos',
          readAt: CREATED_AT,
          actor: null,
          team: { id: 't1', name: 'A' },
          match: matchRow() as NotificationRow['match'],
          post: null,
          comment: null,
        }),
        'yo',
      );
      expect(view).toMatchObject({
        read: true,
        actor: null,
        team: { id: 't1', name: 'A' },
        match: { id: 'm1', homeTeamName: 'A', awayTeamName: 'B', startAt: '2027-03-06T18:00:00.000Z', venueName: 'Cancha 1' },
        post: null,
        comment: null,
      });
      const legacy = matchRow({ ownerId: 'yo', teams: [{ side: null, team: { name: 'A', members: [] } }] });
      expect(toNotificationView(row({ match: legacy as NotificationRow['match'] }), 'yo').match).toMatchObject({ homeTeamName: '', awayTeamName: '' });
    });

    it('partido del que ya no participo → null; como owner sí se ve', () => {
      const notMine = matchRow({ teams: [{ side: 'rival', team: { name: 'B', members: [] } }] });
      expect(toNotificationView(row({ match: notMine as NotificationRow['match'] }), 'yo').match).toBeNull();
      const owned = matchRow({ ownerId: 'yo', teams: [{ side: 'rival', team: { name: 'B', members: [] } }] });
      expect(toNotificationView(row({ match: owned as NotificationRow['match'] }), 'yo').match).not.toBeNull();
    });

    it('publicación que ya no veo → post y comment null; visible por equipo → se muestra', () => {
      const hidden = row({ post: { id: 'p1', body: 'secreto', comuna: { users: [] }, team: null } });
      expect(toNotificationView(hidden, 'yo')).toMatchObject({ post: null, comment: null });
      const byTeam = row({ post: { id: 'p1', body: 'equipo', comuna: null, team: { members: [{ userId: 'yo' }] } }, comment: null });
      expect(toNotificationView(byTeam, 'yo')).toMatchObject({ post: { id: 'p1', excerpt: 'equipo' }, comment: null });
    });

    it('excerpt: una línea, 80 code points y "…" solo si se cortó', () => {
      expect(excerpt('  hola\n\nmundo  ')).toBe('hola mundo');
      expect(excerpt('a'.repeat(80))).toBe('a'.repeat(80));
      expect(excerpt('a'.repeat(81))).toBe(`${'a'.repeat(80)}…`);
      expect(Array.from(excerpt('⚽'.repeat(90)))).toHaveLength(81);
    });
  });

  describe('GET /api/notifications', () => {
    it('200 { items, nextCursor }: filtra SIEMPRE por el usuario del token, orden desc y limit + 1', async () => {
      const findMany = jest
        .spyOn(prisma.notification, 'findMany')
        .mockResolvedValue([row({ id: 'n3' }), row({ id: 'n2' }), row({ id: 'n1' })] as never);

      const res = await request(app).get('/api/notifications?limit=2').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.items.map((n: { id: string }) => n.id)).toEqual(['n3', 'n2']);
      expect(decodeCursor(res.body.data.nextCursor)).toEqual({ createdAt: CREATED_AT, id: 'n2' });
      const args = findMany.mock.calls[0][0] as { where: unknown; orderBy: unknown; take: number };
      expect(args.where).toEqual({ AND: [{ userId: me.id }] });
      expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
      expect(args.take).toBe(3);
    });

    it('category y cursor entran al where; última página → nextCursor null', async () => {
      const findMany = jest.spyOn(prisma.notification, 'findMany').mockResolvedValue([row()] as never);
      const cursor = encodeCursor({ createdAt: CREATED_AT, id: 'n9' });

      const res = await request(app).get(`/api/notifications?category=muro&cursor=${cursor}`).set('Authorization', bearer(me));

      expect(res.body.data.nextCursor).toBeNull();
      expect((findMany.mock.calls[0][0] as { where: unknown }).where).toEqual({
        AND: [
          { userId: me.id },
          { category: 'muro' },
          { OR: [{ createdAt: { lt: CREATED_AT } }, { createdAt: CREATED_AT, id: { lt: 'n9' } }] },
        ],
      });
    });

    it('400 con parámetros inválidos (sin consultar); 401 sin token', async () => {
      const findMany = jest.spyOn(prisma.notification, 'findMany');
      const bad = await request(app).get('/api/notifications?category=otra&foo=1').set('Authorization', bearer(me));
      expect(bad.status).toBe(400);
      expect(bad.body.status).toBe('error');
      expect((await request(app).get('/api/notifications?limit=999').set('Authorization', bearer(me))).status).toBe(400);
      expect((await request(app).get('/api/notifications')).status).toBe(401);
      expect(findMany).not.toHaveBeenCalled();
    });

    it(`rate limit: ${NOTIFICATIONS_READ_RATE_LIMIT} lecturas por minuto y usuario (listado y contador comparten cupo)`, async () => {
      jest.spyOn(prisma.notification, 'findMany').mockResolvedValue([] as never);
      jest.spyOn(prisma.notification, 'groupBy').mockResolvedValue([] as never);
      const other = await seedUser('otra@fenix.app', 'Otra');
      for (let i = 0; i < NOTIFICATIONS_READ_RATE_LIMIT; i += 1) {
        const path = i % 2 === 0 ? '/api/notifications' : '/api/notifications/unread-count';
        expect((await request(app).get(path).set('Authorization', bearer(me))).status).toBe(200);
      }
      const limited = await request(app).get('/api/notifications').set('Authorization', bearer(me));
      expect(limited.status).toBe(429);
      expect(limited.body.status).toBe('error');
      expect((await request(app).get('/api/notifications/unread-count').set('Authorization', bearer(me))).status).toBe(429);
      expect((await request(app).get('/api/notifications').set('Authorization', bearer(other))).status).toBe(200);
    });
  });

  describe('GET /api/notifications/unread-count', () => {
    it('200 { total, byCategory } solo con las sin leer del usuario; categorías ausentes en 0 y desconocidas ignoradas', async () => {
      const groupBy = jest.spyOn(prisma.notification, 'groupBy').mockResolvedValue([
        { category: 'partidos', _count: { _all: 2 } },
        { category: 'muro', _count: { _all: 5 } },
        { category: 'rara', _count: { _all: 9 } },
      ] as never);

      const res = await request(app).get('/api/notifications/unread-count').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { total: 7, byCategory: { partidos: 2, muro: 5, equipo: 0 } } });
      expect(groupBy.mock.calls[0][0]).toEqual({ by: ['category'], where: { userId: me.id, readAt: null }, _count: { _all: true } });
      expect((await request(app).get('/api/notifications/unread-count')).status).toBe(401);
    });
  });

  describe('POST /api/notifications/read', () => {
    const NOW = new Date('2026-11-16T16:00:00.000Z');

    it('sin body → 204 y marca TODAS las sin leer del usuario del token', async () => {
      jest.spyOn(clock, 'now').mockReturnValue(NOW);
      const updateMany = jest.spyOn(prisma.notification, 'updateMany').mockResolvedValue({ count: 3 } as never);

      const res = await request(app).post('/api/notifications/read').set('Authorization', bearer(me));

      expect(res.status).toBe(204);
      expect(res.text).toBe('');
      expect(updateMany).toHaveBeenCalledWith({ where: { userId: me.id, readAt: null }, data: { readAt: NOW } });
    });

    it('con ids → solo esos Y del usuario (un id ajeno no matchea); repetir da 204 igual', async () => {
      jest.spyOn(clock, 'now').mockReturnValue(NOW);
      const updateMany = jest.spyOn(prisma.notification, 'updateMany').mockResolvedValue({ count: 0 } as never);

      for (let i = 0; i < 2; i += 1) {
        const res = await request(app).post('/api/notifications/read').set('Authorization', bearer(me)).send({ ids: ['n1', 'ajena'] });
        expect(res.status).toBe(204);
      }
      expect(updateMany).toHaveBeenCalledTimes(2);
      expect(updateMany).toHaveBeenLastCalledWith({
        where: { userId: me.id, readAt: null, id: { in: ['n1', 'ajena'] } },
        data: { readAt: NOW },
      });
    });

    it('ids: [] → 204 sin tocar la base (no significa "todas")', async () => {
      const updateMany = jest.spyOn(prisma.notification, 'updateMany');
      const res = await request(app).post('/api/notifications/read').set('Authorization', bearer(me)).send({ ids: [] });
      expect(res.status).toBe(204);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('400 con body inválido (sin escribir); 401 sin token', async () => {
      const updateMany = jest.spyOn(prisma.notification, 'updateMany');
      for (const body of [{ ids: 'n1' }, { ids: [1] }, { userId: 'otro' }, ['n1']]) {
        const res = await request(app).post('/api/notifications/read').set('Authorization', bearer(me)).send(body);
        expect(res.status).toBe(400);
        expect(res.body.status).toBe('error');
      }
      expect((await request(app).post('/api/notifications/read')).status).toBe(401);
      expect(updateMany).not.toHaveBeenCalled();
    });

    it(`rate limit: ${NOTIFICATIONS_MARK_RATE_LIMIT} por minuto y usuario`, async () => {
      jest.spyOn(prisma.notification, 'updateMany').mockResolvedValue({ count: 0 } as never);
      for (let i = 0; i < NOTIFICATIONS_MARK_RATE_LIMIT; i += 1) {
        expect((await request(app).post('/api/notifications/read').set('Authorization', bearer(me))).status).toBe(204);
      }
      expect((await request(app).post('/api/notifications/read').set('Authorization', bearer(me))).status).toBe(429);
    });
  });
});
