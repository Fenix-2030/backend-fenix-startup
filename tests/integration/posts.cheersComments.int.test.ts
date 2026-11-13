import request from 'supertest';
import { OFFENSIVE_CONTENT_MESSAGE } from '../../src/modules/posts/service';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  prisma,
  resetDatabase,
  type IntUser,
} from './helpers/db';

/**
 * SCRUM-171 · "¡Vamos!" y comentarios del Muro contra PostgreSQL 17 real:
 * idempotencia y concurrencia de cheers (PK compuesta), 404 por visibilidad,
 * paginación asc con cursor estable, 403/404 de borrado, 422 y 429.
 */
describeIntegration('Muro: cheers y comentarios (SCRUM-171, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let author: IntUser;
  let neighbor: IntUser;
  let outsider: IntUser;
  let postId: string;

  beforeEach(async () => {
    await resetDatabase();
    app = createIntegrationApp();
    author = await createUser('autora@int.fenix.test');
    neighbor = await createUser('vecino@int.fenix.test');
    outsider = await createUser('lejos@int.fenix.test');
    await prisma.user.update({ where: { id: neighbor.id }, data: { nombre: 'Vecino' } });
    await prisma.userComuna.createMany({
      data: [
        { userId: author.id, comunaId: 'nunoa' },
        { userId: neighbor.id, comunaId: 'nunoa' },
        { userId: outsider.id, comunaId: 'maipu' },
      ],
    });
    postId = (
      await prisma.post.create({ data: { authorId: author.id, body: 'pichanga?', audienceType: 'comuna', comunaId: 'nunoa' } })
    ).id;
  });

  afterAll(async () => {
    await resetDatabase();
  });

  const as = (user: IntUser) => bearerFor(user);

  it('AC1: PUT cheer dos veces → 200 con el mismo cheersCount; DELETE dos veces también idempotente', async () => {
    const first = await request(app).put(`/api/posts/${postId}/cheer`).set('Authorization', as(neighbor));
    const second = await request(app).put(`/api/posts/${postId}/cheer`).set('Authorization', as(neighbor));
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ status: 'success', data: { cheersCount: 1, cheeredByMe: true } });
    expect(second.body).toEqual(first.body);

    await request(app).put(`/api/posts/${postId}/cheer`).set('Authorization', as(author));
    const del1 = await request(app).delete(`/api/posts/${postId}/cheer`).set('Authorization', as(neighbor));
    const del2 = await request(app).delete(`/api/posts/${postId}/cheer`).set('Authorization', as(neighbor));
    expect(del1.status).toBe(200);
    expect(del1.body.data).toEqual({ cheersCount: 1, cheeredByMe: false });
    expect(del2.body).toEqual(del1.body);
  });

  it('AC2: PUT concurrentes del mismo usuario dejan una sola fila', async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => request(app).put(`/api/posts/${postId}/cheer`).set('Authorization', as(neighbor))),
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(await prisma.postCheer.count({ where: { postId, userId: neighbor.id } })).toBe(1);
  });

  it('AC3: post no visible → 404 en todas las rutas de cheer y comments', async () => {
    const comment = await prisma.postComment.create({ data: { postId, authorId: author.id, body: 'hola' } });
    const auth = as(outsider);
    const responses = [
      await request(app).put(`/api/posts/${postId}/cheer`).set('Authorization', auth),
      await request(app).delete(`/api/posts/${postId}/cheer`).set('Authorization', auth),
      await request(app).get(`/api/posts/${postId}/comments`).set('Authorization', auth),
      await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', auth).send({ body: 'hola' }),
      await request(app).delete(`/api/posts/${postId}/comments/${comment.id}`).set('Authorization', auth),
      await request(app).put('/api/posts/no-existe/cheer').set('Authorization', as(neighbor)),
    ];
    expect(responses.map((r) => r.status)).toEqual([404, 404, 404, 404, 404, 404]);
    expect(await prisma.postCheer.count()).toBe(0);
    expect(await prisma.postComment.count()).toBe(1);
  });

  it('AC4/AC9: comentar → 201 CommentView sin email y commentsCount sube en el feed', async () => {
    const res = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set('Authorization', as(neighbor))
      .send({ body: '  ¡Yo voy!  ' });
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({
      id: expect.any(String),
      body: '¡Yo voy!',
      createdAt: expect.stringMatching(/Z$/),
      author: { id: neighbor.id, nombre: 'Vecino' },
      canDelete: true,
    });
    expect(JSON.stringify(res.body)).not.toContain(neighbor.email);

    const feed = await request(app).get('/api/posts').set('Authorization', as(author));
    expect(feed.body.data.items[0]).toMatchObject({ id: postId, commentsCount: 1 });
    const list = await request(app).get(`/api/posts/${postId}/comments`).set('Authorization', as(author));
    expect(list.body.data.items[0].canDelete).toBe(true); // autora del post
  });

  it('AC5: comentario con insulto → 422 OFFENSIVE_CONTENT, nada creado', async () => {
    const res = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set('Authorization', as(neighbor))
      .send({ body: 'erí un culiao' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({
      status: 'error',
      message: OFFENSIVE_CONTENT_MESSAGE,
      errors: [{ field: 'body', code: 'OFFENSIVE_CONTENT', message: OFFENSIVE_CONTENT_MESSAGE }],
    });
    expect(await prisma.postComment.count()).toBe(0);
  });

  it('AC6: GET comments pagina asc con cursor estable (createdAt empatados); limit > 50 → 400', async () => {
    const tie = new Date('2026-11-12T12:00:00.000Z');
    await prisma.postComment.createMany({
      data: [
        ...Array.from({ length: 4 }, (_, i) => ({ postId, authorId: neighbor.id, body: `c${i}`, createdAt: tie })),
        { postId, authorId: neighbor.id, body: 'antes', createdAt: new Date('2026-11-12T11:00:00.000Z') },
        { postId, authorId: neighbor.id, body: 'después', createdAt: new Date('2026-11-12T13:00:00.000Z') },
      ],
    });
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `?limit=4&cursor=${cursor}` : '?limit=4';
      const res = await request(app).get(`/api/posts/${postId}/comments${query}`).set('Authorization', as(author));
      expect(res.status).toBe(200);
      seen.push(...res.body.data.items.map((c: { id: string }) => c.id));
      cursor = res.body.data.nextCursor;
      pages += 1;
    } while (cursor && pages < 5);

    const expected = await prisma.postComment.findMany({ where: { postId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
    expect(seen).toEqual(expected.map((c) => c.id));
    expect(pages).toBe(2);

    for (const query of ['?limit=51', '?cursor=zzz', '?sort=desc']) {
      expect((await request(app).get(`/api/posts/${postId}/comments${query}`).set('Authorization', as(author))).status).toBe(400);
    }
  });

  it('AC7: borra el autor del comentario o el autor del post (204); otro que ve el post → 403; de otro post → 404', async () => {
    const third = await createUser('tercero@int.fenix.test');
    await prisma.userComuna.create({ data: { userId: third.id, comunaId: 'nunoa' } });
    const byNeighbor1 = await prisma.postComment.create({ data: { postId, authorId: neighbor.id, body: 'uno' } });
    const byNeighbor2 = await prisma.postComment.create({ data: { postId, authorId: neighbor.id, body: 'dos' } });
    const otherPost = await prisma.post.create({ data: { authorId: neighbor.id, body: 'otro', audienceType: 'comuna', comunaId: 'nunoa' } });
    const elsewhere = await prisma.postComment.create({ data: { postId: otherPost.id, authorId: neighbor.id, body: 'tres' } });

    const forbidden = await request(app).delete(`/api/posts/${postId}/comments/${byNeighbor1.id}`).set('Authorization', as(third));
    expect(forbidden.status).toBe(403);

    const wrongPost = await request(app).delete(`/api/posts/${postId}/comments/${elsewhere.id}`).set('Authorization', as(neighbor));
    expect(wrongPost.status).toBe(404);

    expect((await request(app).delete(`/api/posts/${postId}/comments/${byNeighbor1.id}`).set('Authorization', as(neighbor))).status).toBe(204);
    expect((await request(app).delete(`/api/posts/${postId}/comments/${byNeighbor2.id}`).set('Authorization', as(author))).status).toBe(204);
    expect((await request(app).delete(`/api/posts/${postId}/comments/${byNeighbor2.id}`).set('Authorization', as(author))).status).toBe(404);
    expect(await prisma.postComment.count()).toBe(1);
  });

  it('AC8: el comentario 21 en un minuto → 429 (por usuario)', async () => {
    for (let i = 0; i < 20; i += 1) {
      const res = await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: `c${i}` });
      expect(res.status).toBe(201);
    }
    const limited = await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: 'otro' });
    expect(limited.status).toBe(429);
    const other = await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(author)).send({ body: 'yo' });
    expect(other.status).toBe(201);
  });

  it('401 sin sesión en las cinco rutas', async () => {
    const statuses = [
      (await request(app).put(`/api/posts/${postId}/cheer`)).status,
      (await request(app).delete(`/api/posts/${postId}/cheer`)).status,
      (await request(app).get(`/api/posts/${postId}/comments`)).status,
      (await request(app).post(`/api/posts/${postId}/comments`).send({ body: 'x' })).status,
      (await request(app).delete(`/api/posts/${postId}/comments/abc`)).status,
    ];
    expect(statuses).toEqual([401, 401, 401, 401, 401]);
  });

  it('borrar la publicación borra sus cheers y comentarios (cascade); FK a post inexistente llega como P2003', async () => {
    await prisma.postCheer.create({ data: { postId, userId: neighbor.id } });
    await prisma.postComment.create({ data: { postId, authorId: neighbor.id, body: 'x' } });
    await prisma.post.delete({ where: { id: postId } });
    expect(await prisma.postCheer.count()).toBe(0);
    expect(await prisma.postComment.count()).toBe(0);

    // El servicio traduce P2003 a 404 cuando la publicación se borra entre la lectura y la escritura.
    await expect(
      prisma.postComment.create({ data: { postId, authorId: neighbor.id, body: 'tarde' } }),
    ).rejects.toMatchObject({ code: 'P2003' });
    await expect(
      prisma.postCheer.createMany({ data: [{ postId, userId: neighbor.id }], skipDuplicates: true }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });
  describe('SCRUM-176: comentarios invisibles, bidi y NUL', () => {
    const comment = (body: string) =>
      request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body });

    it('AC4: solo ZWSP, ZWSP+espacios, solo RLO, RLO dentro de texto y NUL → 400 sin fila', async () => {
      for (const body of ['\u200B', ' \u200B \u200B ', '\u202E', 'yo voy \u202Eno', '\uFEFF\u2060']) {
        const res = await comment(body);
        expect(res.status).toBe(400);
        expect(res.body.errors).toEqual([{ field: 'body', message: expect.any(String) }]);
      }
      const nul = await comment('yo\u0000voy');
      expect(nul.status).toBe(400);
      expect(nul.body).toEqual({ status: 'error', message: 'JSON inválido en el body' });
      expect(await prisma.postComment.count()).toBe(0);
    });

    it('AC5: emojis, tildes/ñ, emoji con ZWJ y saltos de línea siguen comentándose (201)', async () => {
      const texts = ['¡Yo voy! 😀', 'Mañana en Ñuñoa, ¿sí?', 'Vamos 🏃\u200D♀️ rápido', 'Uno\nDos'];
      for (const body of texts) {
        const res = await comment(body);
        expect(res.status).toBe(201);
        expect(res.body.data.body).toBe(body);
      }
      expect(await prisma.postComment.count()).toBe(texts.length);
    });
  });
});
