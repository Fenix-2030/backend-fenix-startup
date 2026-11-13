import request from 'supertest';
import { prisma } from '../../../src/config/prisma';
import {
  CANNOT_DELETE_COMMENT_MESSAGE,
  COMMENT_NOT_FOUND_MESSAGE,
  OFFENSIVE_CONTENT_MESSAGE,
  POST_NOT_FOUND_MESSAGE,
  afterCommentCursorWhere,
} from '../../../src/modules/posts/service';
import { toCommentView } from '../../../src/modules/posts/serialization';
import {
  COMMENT_BODY_ERROR,
  UNKNOWN_FIELD_ERROR,
  decodeCursor,
  encodeCursor,
  validateCommentsQuery,
  validateCreateComment,
} from '../../../src/modules/posts/validation';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

/**
 * SCRUM-171 · cheers y comentarios con Prisma stubbeado. Idempotencia real,
 * concurrencia, cascade y P2003 se prueban en
 * tests/integration/posts.cheersComments.int.test.ts (Postgres 17).
 */
const CREATED_AT = new Date('2026-11-12T20:00:00.000Z');
const fkError = Object.assign(new Error('fk'), { code: 'P2003' });

function commentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ccom1',
    body: 'buena',
    createdAt: CREATED_AT,
    authorId: 'otro',
    author: { id: 'otro', nombre: 'Otro' },
    ...overrides,
  };
}

describe('Muro: cheers y comentarios (SCRUM-171)', () => {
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

  function visible(authorId = 'autora') {
    return jest.spyOn(prisma.post, 'findFirst').mockResolvedValue({ id: 'cpost1', authorId } as never);
  }

  describe('validación y serialización', () => {
    it('comentario: trim, 1..300 code points, claves desconocidas y no-objeto → error', () => {
      expect(validateCreateComment({ body: '  hola ' })).toEqual({ errors: [], value: { body: 'hola' } });
      expect(validateCreateComment({ body: '⚽'.repeat(300) }).value).not.toBeNull();
      expect(validateCreateComment({ body: 'a'.repeat(301) }).errors).toEqual([{ field: 'body', message: COMMENT_BODY_ERROR }]);
      expect(validateCreateComment({ body: 'x', foto: 1 }).errors).toEqual([{ field: 'foto', message: UNKNOWN_FIELD_ERROR }]);
      expect(validateCreateComment('x').value).toBeNull();
    });

    it('query de comentarios: defaults, desconocidos y repetidos → error', () => {
      expect(validateCommentsQuery({})).toEqual({ errors: [], value: { limit: 20, cursor: null } });
      expect(validateCommentsQuery({ filter: 'all' }).value).toBeNull();
      expect(validateCommentsQuery({ limit: '51' }).value).toBeNull();
    });

    it('CommentView exacto: canDelete para autor del comentario o del post', () => {
      expect(toCommentView(commentRow(), 'autora', 'otro')).toEqual({
        id: 'ccom1',
        body: 'buena',
        createdAt: '2026-11-12T20:00:00.000Z',
        author: { id: 'otro', nombre: 'Otro' },
        canDelete: true,
      });
      expect(toCommentView(commentRow(), 'autora', 'autora').canDelete).toBe(true);
      expect(toCommentView(commentRow(), 'autora', 'tercero').canDelete).toBe(false);
    });

    it('cursor asc: createdAt mayor, o igual con id mayor', () => {
      expect(afterCommentCursorWhere({ createdAt: CREATED_AT, id: 'c1' })).toEqual({
        OR: [{ createdAt: { gt: CREATED_AT } }, { createdAt: CREATED_AT, id: { gt: 'c1' } }],
      });
    });
  });

  describe('PUT/DELETE /api/posts/:postId/cheer', () => {
    it('PUT → 200 { cheersCount, cheeredByMe: true } con createMany skipDuplicates', async () => {
      visible();
      const createMany = jest.spyOn(prisma.postCheer, 'createMany').mockResolvedValue({ count: 0 } as never);
      jest.spyOn(prisma.postCheer, 'count').mockResolvedValue(4 as never);

      const res = await request(app).put('/api/posts/cpost1/cheer').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { cheersCount: 4, cheeredByMe: true } });
      expect(createMany).toHaveBeenCalledWith({ data: [{ postId: 'cpost1', userId: me.id }], skipDuplicates: true });
    });

    it('PUT: P2003 (post borrado entre lectura y escritura) → 404; otro error → 500', async () => {
      visible();
      jest.spyOn(prisma.postCheer, 'createMany').mockRejectedValueOnce(fkError as never);
      const gone = await request(app).put('/api/posts/cpost1/cheer').set('Authorization', bearer(me));
      expect(gone.status).toBe(404);
      expect(gone.body.message).toBe(POST_NOT_FOUND_MESSAGE);

      jest.spyOn(prisma.postCheer, 'createMany').mockRejectedValueOnce(new Error('boom') as never);
      expect((await request(app).put('/api/posts/cpost1/cheer').set('Authorization', bearer(me))).status).toBe(500);
    });

    it('DELETE → 200 { cheersCount, cheeredByMe: false }', async () => {
      visible();
      const deleteMany = jest.spyOn(prisma.postCheer, 'deleteMany').mockResolvedValue({ count: 0 } as never);
      jest.spyOn(prisma.postCheer, 'count').mockResolvedValue(2 as never);

      const res = await request(app).delete('/api/posts/cpost1/cheer').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ cheersCount: 2, cheeredByMe: false });
      expect(deleteMany).toHaveBeenCalledWith({ where: { postId: 'cpost1', userId: me.id } });
    });

    it('post no visible → 404 sin escribir; 401 sin token; id malformado → 400', async () => {
      jest.spyOn(prisma.post, 'findFirst').mockResolvedValue(null as never);
      const createMany = jest.spyOn(prisma.postCheer, 'createMany');
      expect((await request(app).put('/api/posts/cpost1/cheer').set('Authorization', bearer(me))).status).toBe(404);
      expect((await request(app).delete('/api/posts/cpost1/cheer').set('Authorization', bearer(me))).status).toBe(404);
      expect(createMany).not.toHaveBeenCalled();
      expect((await request(app).put('/api/posts/cpost1/cheer')).status).toBe(401);
      expect((await request(app).put('/api/posts/a%20b/cheer').set('Authorization', bearer(me))).status).toBe(400);
    });
  });

  describe('GET /api/posts/:postId/comments', () => {
    it('200 asc, pide limit+1 y nextCursor del último de la página', async () => {
      visible(me.id);
      const findMany = jest
        .spyOn(prisma.postComment, 'findMany')
        .mockResolvedValue([commentRow({ id: 'c1' }), commentRow({ id: 'c2' }), commentRow({ id: 'c3' })] as never);

      const res = await request(app).get('/api/posts/cpost1/comments?limit=2').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.data.items.map((c: { id: string; canDelete: boolean }) => [c.id, c.canDelete])).toEqual([
        ['c1', true],
        ['c2', true],
      ]);
      expect(decodeCursor(res.body.data.nextCursor)).toEqual({ createdAt: CREATED_AT, id: 'c2' });
      const args = findMany.mock.calls[0][0] as Record<string, unknown>;
      expect(args).toMatchObject({ where: { postId: 'cpost1' }, take: 3, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    });

    it('con cursor agrega la condición; última página → nextCursor null', async () => {
      visible();
      const findMany = jest.spyOn(prisma.postComment, 'findMany').mockResolvedValue([commentRow()] as never);
      const cursor = encodeCursor({ createdAt: CREATED_AT, id: 'c0' });

      const res = await request(app).get(`/api/posts/cpost1/comments?cursor=${cursor}`).set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.data.nextCursor).toBeNull();
      expect((findMany.mock.calls[0][0] as { where: { AND: unknown[] } }).where.AND).toHaveLength(2);
    });

    it('400 con query inválida; 404 si el post no es visible', async () => {
      expect((await request(app).get('/api/posts/cpost1/comments?limit=99').set('Authorization', bearer(me))).status).toBe(400);
      jest.spyOn(prisma.post, 'findFirst').mockResolvedValue(null as never);
      expect((await request(app).get('/api/posts/cpost1/comments').set('Authorization', bearer(me))).status).toBe(404);
    });
  });

  describe('POST /api/posts/:postId/comments', () => {
    it('201 CommentView', async () => {
      visible();
      const create = jest
        .spyOn(prisma.postComment, 'create')
        .mockResolvedValue(commentRow({ authorId: me.id, author: { id: me.id, nombre: 'Yo' } }) as never);

      const res = await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'voy' });

      expect(res.status).toBe(201);
      expect(res.body.data).toEqual({
        id: 'ccom1',
        body: 'buena',
        createdAt: '2026-11-12T20:00:00.000Z',
        author: { id: me.id, nombre: 'Yo' },
        canDelete: true,
      });
      expect((create.mock.calls[0][0] as { data: unknown }).data).toEqual({ postId: 'cpost1', authorId: me.id, body: 'voy' });
    });

    it('422 OFFENSIVE_CONTENT antes de tocar la base; 400 body inválido', async () => {
      const findFirst = jest.spyOn(prisma.post, 'findFirst');
      const res = await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'c t m' });
      expect(res.status).toBe(422);
      expect(res.body.errors).toEqual([{ field: 'body', code: 'OFFENSIVE_CONTENT', message: OFFENSIVE_CONTENT_MESSAGE }]);
      expect(findFirst).not.toHaveBeenCalled();
      expect((await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: '' })).status).toBe(400);
    });

    it('P2003 → 404; otro error → 500', async () => {
      visible();
      jest.spyOn(prisma.postComment, 'create').mockRejectedValueOnce(fkError as never);
      expect((await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'x' })).status).toBe(404);
      jest.spyOn(prisma.postComment, 'create').mockRejectedValueOnce(new Error('boom') as never);
      expect((await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'x' })).status).toBe(500);
    });

    it('429 en el comentario 21 del minuto', async () => {
      visible();
      jest.spyOn(prisma.postComment, 'create').mockResolvedValue(commentRow() as never);
      for (let i = 0; i < 20; i += 1) {
        expect((await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'x' })).status).toBe(201);
      }
      expect((await request(app).post('/api/posts/cpost1/comments').set('Authorization', bearer(me)).send({ body: 'x' })).status).toBe(429);
    });
  });

  describe('DELETE /api/posts/:postId/comments/:commentId', () => {
    it('204 para el autor del comentario y para el autor del post', async () => {
      visible('autora');
      jest.spyOn(prisma.postComment, 'findFirst').mockResolvedValue({ authorId: me.id } as never);
      const deleteMany = jest.spyOn(prisma.postComment, 'deleteMany').mockResolvedValue({ count: 1 } as never);
      expect((await request(app).delete('/api/posts/cpost1/comments/ccom1').set('Authorization', bearer(me))).status).toBe(204);
      expect(deleteMany).toHaveBeenCalledWith({ where: { id: 'ccom1', postId: 'cpost1' } });

      visible(me.id);
      jest.spyOn(prisma.postComment, 'findFirst').mockResolvedValue({ authorId: 'otro' } as never);
      expect((await request(app).delete('/api/posts/cpost1/comments/ccom1').set('Authorization', bearer(me))).status).toBe(204);
    });

    it('403 si ve el post pero no es autor de nada', async () => {
      visible('autora');
      jest.spyOn(prisma.postComment, 'findFirst').mockResolvedValue({ authorId: 'otro' } as never);
      const deleteMany = jest.spyOn(prisma.postComment, 'deleteMany');
      const res = await request(app).delete('/api/posts/cpost1/comments/ccom1').set('Authorization', bearer(me));
      expect(res.status).toBe(403);
      expect(res.body.message).toBe(CANNOT_DELETE_COMMENT_MESSAGE);
      expect(deleteMany).not.toHaveBeenCalled();
    });

    it('404 si el comentario no es de ese post, o si otro request lo borró (count 0)', async () => {
      visible();
      const findFirst = jest.spyOn(prisma.postComment, 'findFirst').mockResolvedValueOnce(null as never);
      const res = await request(app).delete('/api/posts/cpost1/comments/ccom9').set('Authorization', bearer(me));
      expect(res.status).toBe(404);
      expect(res.body.message).toBe(COMMENT_NOT_FOUND_MESSAGE);
      expect(findFirst).toHaveBeenCalledWith({ where: { id: 'ccom9', postId: 'cpost1' }, select: { authorId: true } });

      jest.spyOn(prisma.postComment, 'findFirst').mockResolvedValueOnce({ authorId: me.id } as never);
      jest.spyOn(prisma.postComment, 'deleteMany').mockResolvedValue({ count: 0 } as never);
      expect((await request(app).delete('/api/posts/cpost1/comments/ccom1').set('Authorization', bearer(me))).status).toBe(404);
    });

    it('400 con commentId malformado; 401 sin token', async () => {
      expect((await request(app).delete('/api/posts/cpost1/comments/a%20b').set('Authorization', bearer(me))).status).toBe(400);
      expect((await request(app).delete('/api/posts/cpost1/comments/ccom1')).status).toBe(401);
    });
  });
});
