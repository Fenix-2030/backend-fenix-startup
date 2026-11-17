import request from 'supertest';
import { prisma } from '../../../src/config/prisma';
import { POST_NOT_FOUND_MESSAGE } from '../../../src/modules/posts/service';
import { postViewSelect } from '../../../src/modules/posts/serialization';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __lockTimeoutSets, __resetMockPrisma, __storedNotifications, __transactionOptions } from '../../helpers/prismaMock';

/**
 * SCRUM-195 · el Muro emite notificaciones en la transacción del evento y
 * expone GET /api/posts/:postId. Con Prisma stubbeado; agrupación, concurrencia
 * y rollback reales en tests/integration/notifications.int.test.ts.
 */
const CREATED_AT = new Date('2026-11-12T20:00:00.000Z');

describe('Muro → notificaciones y GET /api/posts/:postId (SCRUM-195)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    jest.restoreAllMocks();
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo');
    jest.spyOn(prisma.userComuna, 'findMany').mockResolvedValue([{ comunaId: 'nunoa' }] as never);
    jest.spyOn(prisma.teamMember, 'findMany').mockResolvedValue([] as never);
  });

  const visible = (authorId = 'autora') =>
    jest.spyOn(prisma.post, 'findFirst').mockResolvedValue({ id: 'cpost1', authorId } as never);

  function stubComment() {
    return jest.spyOn(prisma.postComment, 'create').mockResolvedValue({
      id: 'ccom1',
      body: 'voy',
      createdAt: CREATED_AT,
      authorId: me.id,
      author: { id: me.id, nombre: 'Yo' },
    } as never);
  }

  describe('comentar', () => {
    it('201 y POST_COMMENT al autor de la publicación, en una transacción con lock_timeout', async () => {
      visible('autora');
      stubComment();

      const res = await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'voy' });

      expect(res.status).toBe(201);
      expect(__transactionOptions()).toHaveLength(1);
      expect(__lockTimeoutSets()).toBe(1);
      expect(__storedNotifications()).toEqual([
        expect.objectContaining({
          userId: 'autora',
          type: 'POST_COMMENT',
          category: 'muro',
          actorId: me.id,
          postId: 'cpost1',
          commentId: 'ccom1',
          matchId: null,
          teamId: null,
        }),
      ]);
    });

    it('comentar mi propia publicación no me notifica', async () => {
      visible(me.id);
      stubComment();
      const res = await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'voy' });
      expect(res.status).toBe(201);
      expect(__storedNotifications()).toEqual([]);
    });

    it('si la notificación falla, el comentario no responde 201 (misma transacción)', async () => {
      visible('autora');
      stubComment();
      jest.spyOn(prisma.notification, 'create').mockRejectedValue(new Error('boom') as never);
      const res = await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'voy' });
      expect(res.status).toBe(500);
    });
  });

  describe('"¡Vamos!"', () => {
    function stubGroup(options: { cheers: number; existing: { id: string } | null }) {
      const lock = jest.spyOn(prisma, '$queryRaw').mockResolvedValue([{ id: 'cpost1' }] as never);
      // 1ª llamada a count = recuento del grupo (dentro de la tx); 2ª = cheersCount de la respuesta.
      const count = jest.spyOn(prisma.postCheer, 'count').mockResolvedValueOnce(options.cheers as never).mockResolvedValue(5 as never);
      jest.spyOn(prisma.notification, 'findFirst').mockResolvedValue(options.existing as never);
      return { lock, count };
    }

    it('cheer NUEVO → notificación agrupada al autor dentro de la transacción', async () => {
      visible('autora');
      jest.spyOn(prisma.postCheer, 'createMany').mockResolvedValue({ count: 1 } as never);
      const { lock, count } = stubGroup({ cheers: 3, existing: null });

      const res = await request(app).put('/api/posts/cpost1/cheer').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ cheersCount: 5, cheeredByMe: true });
      expect(lock).toHaveBeenCalledTimes(1);
      expect(count).toHaveBeenNthCalledWith(1, { where: { postId: 'cpost1', userId: { not: 'autora' } } });
      expect(__storedNotifications()).toEqual([
        expect.objectContaining({ userId: 'autora', type: 'POST_CHEER', category: 'muro', actorId: me.id, actorCount: 3, postId: 'cpost1', readAt: null }),
      ]);
      expect(__lockTimeoutSets()).toBe(1);
    });

    it('cheer repetido (count 0) → no toca notificaciones', async () => {
      visible('autora');
      jest.spyOn(prisma.postCheer, 'createMany').mockResolvedValue({ count: 0 } as never);
      jest.spyOn(prisma.postCheer, 'count').mockResolvedValue(1 as never);
      const lock = jest.spyOn(prisma, '$queryRaw');
      expect((await request(app).put('/api/posts/cpost1/cheer').set('Authorization', bearer(me))).status).toBe(200);
      expect(lock).not.toHaveBeenCalled();
      expect(__storedNotifications()).toEqual([]);
    });

    it('cheer a mi propia publicación → no notifica', async () => {
      visible(me.id);
      jest.spyOn(prisma.postCheer, 'createMany').mockResolvedValue({ count: 1 } as never);
      jest.spyOn(prisma.postCheer, 'count').mockResolvedValue(1 as never);
      const lock = jest.spyOn(prisma, '$queryRaw');
      expect((await request(app).put('/api/posts/cpost1/cheer').set('Authorization', bearer(me))).status).toBe(200);
      expect(lock).not.toHaveBeenCalled();
      expect(__storedNotifications()).toEqual([]);
    });

    it('uncheer que borró → recalcula: sin otros cheers borra la notificación', async () => {
      visible('autora');
      jest.spyOn(prisma.postCheer, 'deleteMany').mockResolvedValue({ count: 1 } as never);
      stubGroup({ cheers: 0, existing: { id: 'n1' } });
      const deleteMany = jest.spyOn(prisma.notification, 'deleteMany').mockResolvedValue({ count: 1 } as never);

      const res = await request(app).delete('/api/posts/cpost1/cheer').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ cheersCount: 5, cheeredByMe: false });
      expect(deleteMany).toHaveBeenCalledWith({ where: { id: 'n1' } });
    });

    it('uncheer que no borró nada, o del propio autor → no recalcula', async () => {
      const lock = jest.spyOn(prisma, '$queryRaw');
      jest.spyOn(prisma.postCheer, 'count').mockResolvedValue(0 as never);
      visible('autora');
      jest.spyOn(prisma.postCheer, 'deleteMany').mockResolvedValue({ count: 0 } as never);
      expect((await request(app).delete('/api/posts/cpost1/cheer').set('Authorization', bearer(me))).status).toBe(200);
      visible(me.id);
      jest.spyOn(prisma.postCheer, 'deleteMany').mockResolvedValue({ count: 1 } as never);
      expect((await request(app).delete('/api/posts/cpost1/cheer').set('Authorization', bearer(me))).status).toBe(200);
      expect(lock).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/posts/:postId', () => {
    const postRow = {
      id: 'cpost1',
      body: 'pichanga?',
      createdAt: CREATED_AT,
      authorId: 'autora',
      audienceType: 'comuna',
      author: { id: 'autora', nombre: 'Autora' },
      comuna: { id: 'nunoa', nombre: 'Ñuñoa' },
      team: null,
      match: null,
      cheers: [{ userId: 'x' }],
      _count: { cheers: 2, comments: 1 },
    };

    it('200 PostView (misma forma del feed) con la regla de visibilidad en el where', async () => {
      const findFirst = jest.spyOn(prisma.post, 'findFirst').mockResolvedValue(postRow as never);

      const res = await request(app).get('/api/posts/cpost1').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'success',
        data: {
          id: 'cpost1',
          body: 'pichanga?',
          createdAt: '2026-11-12T20:00:00.000Z',
          author: { id: 'autora', nombre: 'Autora' },
          audience: { type: 'comuna', comuna: { id: 'nunoa', name: 'Ñuñoa' } },
          match: null,
          cheersCount: 2,
          cheeredByMe: true,
          commentsCount: 1,
          canDelete: false,
        },
      });
      expect(findFirst.mock.calls[0][0]).toEqual({
        where: { AND: [{ id: 'cpost1' }, { OR: [{ comunaId: { in: ['nunoa'] } }, { teamId: { in: [] } }] }] },
        select: postViewSelect(me.id),
      });
    });

    it('404 si no existe o no es visible; 400 id inválido; 401 sin token', async () => {
      jest.spyOn(prisma.post, 'findFirst').mockResolvedValue(null as never);
      const missing = await request(app).get('/api/posts/cpost1').set('Authorization', bearer(me));
      expect(missing.status).toBe(404);
      expect(missing.body).toEqual({ status: 'error', message: POST_NOT_FOUND_MESSAGE });
      expect((await request(app).get('/api/posts/a%20b').set('Authorization', bearer(me))).status).toBe(400);
      expect((await request(app).get('/api/posts/cpost1')).status).toBe(401);
    });
  });
});
