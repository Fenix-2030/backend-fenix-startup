import request from 'supertest';
import { OFFENSIVE_CONTENT_MESSAGE } from '../../src/modules/posts/service';
import { INVALID_TEXT_MESSAGE, mapPrismaError } from '../../src/utils/prismaErrors';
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
 * SCRUM-170 · Muro (publicaciones) contra PostgreSQL 17 real: visibilidad en el
 * `where`, cursor estable con createdAt empatados, CHECK de audiencia, acceso
 * denegado por endpoint, filtro ofensivo, partido adjunto y rate limit.
 */
describeIntegration('Muro: publicaciones (SCRUM-170, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  /** Vecina de Ñuñoa sin equipos (comparte comuna con world.proposer). */
  let neighbor: IntUser;

  beforeEach(async () => {
    await resetDatabase();
    app = createIntegrationApp();
    world = await seedWorld();
    neighbor = await createUser('vecina@int.fenix.test');
    await prisma.userComuna.createMany({
      data: [
        { userId: world.proposer.id, comunaId: 'nunoa' },
        { userId: neighbor.id, comunaId: 'nunoa' },
        { userId: world.rivalCaptain.id, comunaId: 'maipu' },
      ],
    });
  });

  afterAll(async () => {
    await resetDatabase();
  });

  function post(user: IntUser, body: unknown) {
    return request(app).post('/api/posts').set('Authorization', bearerFor(user)).send(body as object);
  }

  function feed(user: IntUser, query = '') {
    return request(app).get(`/api/posts${query}`).set('Authorization', bearerFor(user));
  }

  async function insertPost(data: {
    authorId: string;
    comunaId?: string;
    teamId?: string;
    createdAt?: Date;
    body?: string;
  }): Promise<string> {
    const row = await prisma.post.create({
      data: {
        authorId: data.authorId,
        body: data.body ?? 'hola',
        audienceType: data.teamId ? 'team' : 'comuna',
        comunaId: data.comunaId ?? null,
        teamId: data.teamId ?? null,
        ...(data.createdAt ? { createdAt: data.createdAt } : {}),
      },
    });
    return row.id;
  }

  it('AC1: publica en su comuna → 201 PostView exacto y aparece primero en su feed', async () => {
    await insertPost({ authorId: neighbor.id, comunaId: 'nunoa', createdAt: new Date('2026-01-01T00:00:00.000Z') });

    const res = await post(world.proposer, { body: '  ¿Alguien para una pichanga el sábado?  ', audience: { type: 'comuna', id: 'nunoa' } });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('success');
    expect(res.body.data).toEqual({
      id: expect.any(String),
      body: '¿Alguien para una pichanga el sábado?',
      createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
      author: { id: world.proposer.id, nombre: world.proposer.email },
      audience: { type: 'comuna', comuna: { id: 'nunoa', name: 'Ñuñoa' } },
      match: null,
      cheersCount: 0,
      cheeredByMe: false,
      commentsCount: 0,
      canDelete: true,
    });

    const list = await feed(world.proposer);
    expect(list.status).toBe(200);
    expect(list.body.data.items[0].id).toBe(res.body.data.id);
    expect(list.body.data.items).toHaveLength(2);
    expect(list.body.data.nextCursor).toBeNull();
  });

  it('AC2: comuna que no tiene / equipo que no integra / equipo archivado → 403 NOT_IN_AUDIENCE, nada creado', async () => {
    const otherComuna = await post(world.proposer, { body: 'hola', audience: { type: 'comuna', id: 'maipu' } });
    const notMember = await post(world.proposer, { body: 'hola', audience: { type: 'team', id: world.rivalTeamId } });
    await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: true } });
    const archived = await post(world.proposer, { body: 'hola', audience: { type: 'team', id: world.proposerTeamId } });

    for (const res of [otherComuna, notMember, archived]) {
      expect(res.status).toBe(403);
      expect(res.body.status).toBe('error');
      expect(res.body.errors).toEqual([{ field: 'audience', code: 'NOT_IN_AUDIENCE', message: res.body.message }]);
    }
    expect(await prisma.post.count()).toBe(0);
  });

  it('AC3: insultos (tildes, mayúsculas, leet, repetición, separadores) → 422 con el mensaje del contrato; nada creado', async () => {
    const offensive = ['MARICÓN', 'put4', 'culiaaaaaooo', 'c.t.m', 'hijo de puta', 'weón aweonao', 'eres un saco de wea'];
    for (const body of offensive) {
      const res = await post(world.proposer, { body, audience: { type: 'comuna', id: 'nunoa' } });
      expect({ body, status: res.status }).toEqual({ body, status: 422 });
      expect(res.body).toEqual({
        status: 'error',
        message: OFFENSIVE_CONTENT_MESSAGE,
        errors: [{ field: 'body', code: 'OFFENSIVE_CONTENT', message: OFFENSIVE_CONTENT_MESSAGE }],
      });
    }
    expect(await prisma.post.count()).toBe(0);
  });

  it('AC3: "computadora", "disputa", "Putaendo" y "weón" se publican', async () => {
    for (const body of ['Traigan la computadora', 'Qué disputa más buena', 'Jugamos en Putaendo', 'Vamos weón, se puede']) {
      const res = await post(world.proposer, { body, audience: { type: 'comuna', id: 'nunoa' } });
      expect({ body, status: res.status }).toEqual({ body, status: 201 });
    }
  });

  it('AC4: quien no comparte comuna ni equipo no lo ve en el feed y su DELETE da 404', async () => {
    const postId = await insertPost({ authorId: world.proposer.id, comunaId: 'nunoa' });

    const list = await feed(world.outsider);
    expect(list.status).toBe(200);
    expect(list.body.data).toEqual({ items: [], nextCursor: null });

    const del = await request(app).delete(`/api/posts/${postId}`).set('Authorization', bearerFor(world.outsider));
    expect(del.status).toBe(404);
    expect(await prisma.post.count()).toBe(1);
  });

  it('AC4: la vecina ve el post de comuna; los posts de equipo solo los ven los miembros', async () => {
    const comunaPost = await insertPost({ authorId: world.proposer.id, comunaId: 'nunoa' });
    const teamPost = await insertPost({ authorId: world.rivalPlayer.id, teamId: world.rivalTeamId });

    const neighborFeed = await feed(neighbor);
    expect(neighborFeed.body.data.items.map((p: { id: string }) => p.id)).toEqual([comunaPost]);

    const captainFeed = await feed(world.rivalCaptain);
    expect(captainFeed.body.data.items.map((p: { id: string }) => p.id)).toEqual([teamPost]);
    expect(captainFeed.body.data.items[0].audience).toEqual({ type: 'team', team: { id: world.rivalTeamId, name: 'B' } });
  });

  it('AC5: el capitán borra el post de su equipo (204); un jugador que no es autor → 403', async () => {
    const byCaptain = await insertPost({ authorId: world.rivalCaptain.id, teamId: world.rivalTeamId });
    const byPlayer = await insertPost({ authorId: world.rivalPlayer.id, teamId: world.rivalTeamId });

    const asCaptainFeed = await feed(world.rivalCaptain);
    expect(asCaptainFeed.body.data.items.every((p: { canDelete: boolean }) => p.canDelete)).toBe(true);
    const asPlayerFeed = await feed(world.rivalPlayer);
    const canDelete = Object.fromEntries(
      asPlayerFeed.body.data.items.map((p: { id: string; canDelete: boolean }) => [p.id, p.canDelete]),
    );
    expect(canDelete).toEqual({ [byCaptain]: false, [byPlayer]: true });

    const forbidden = await request(app).delete(`/api/posts/${byCaptain}`).set('Authorization', bearerFor(world.rivalPlayer));
    expect(forbidden.status).toBe(403);

    const ok = await request(app).delete(`/api/posts/${byPlayer}`).set('Authorization', bearerFor(world.rivalCaptain));
    expect(ok.status).toBe(204);
    expect(await prisma.post.findUnique({ where: { id: byPlayer } })).toBeNull();

    const own = await request(app).delete(`/api/posts/${byCaptain}`).set('Authorization', bearerFor(world.rivalCaptain));
    expect(own.status).toBe(204);
  });

  it('AC5: en un post de comuna solo borra el autor (la vecina recibe 403)', async () => {
    const postId = await insertPost({ authorId: world.proposer.id, comunaId: 'nunoa' });
    const res = await request(app).delete(`/api/posts/${postId}`).set('Authorization', bearerFor(neighbor));
    expect(res.status).toBe(403);
  });

  it('AC6: cursor estable con createdAt idénticos: sin repetir ni saltar; cursor corrupto → 400', async () => {
    const tie = new Date('2026-11-01T12:00:00.000Z');
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await insertPost({ authorId: neighbor.id, comunaId: 'nunoa', createdAt: tie }));
    }
    ids.push(await insertPost({ authorId: neighbor.id, comunaId: 'nunoa', createdAt: new Date('2026-11-01T11:00:00.000Z') }));
    ids.push(await insertPost({ authorId: neighbor.id, comunaId: 'nunoa', createdAt: new Date('2026-11-01T13:00:00.000Z') }));

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query: string = cursor ? `?limit=2&cursor=${cursor}` : '?limit=2';
      const res = await feed(world.proposer, query);
      expect(res.status).toBe(200);
      seen.push(...res.body.data.items.map((p: { id: string }) => p.id));
      cursor = res.body.data.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);

    const expected = await prisma.post.findMany({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true } });
    expect(seen).toEqual(expected.map((p) => p.id));
    expect(new Set(seen).size).toBe(7);
    expect(pages).toBe(4);

    for (const bad of ['%%%', 'bm9wZQ', Buffer.from('2026-02-30T00:00:00.000Z|abc').toString('base64url')]) {
      const res = await feed(world.proposer, `?cursor=${bad}`);
      expect(res.status).toBe(400);
    }
    expect((await feed(world.proposer, '?limit=51')).status).toBe(400);
    expect((await feed(world.proposer, '?limit=0')).status).toBe(400);
    expect((await feed(world.proposer, '?foo=1')).status).toBe(400);
  });

  it('AC7: filter=team solo equipos; filter=comunas solo comunas', async () => {
    const comunaPost = await insertPost({ authorId: world.proposer.id, comunaId: 'nunoa' });
    const teamPost = await insertPost({ authorId: world.proposer.id, teamId: world.proposerTeamId });

    const ids = async (query: string) => (await feed(world.proposer, query)).body.data.items.map((p: { id: string }) => p.id);
    expect(await ids('?filter=team')).toEqual([teamPost]);
    expect(await ids('?filter=comunas')).toEqual([comunaPost]);
    expect((await ids('?filter=all')).sort()).toEqual([comunaPost, teamPost].sort());
    expect((await feed(world.proposer, '?filter=otro')).status).toBe(400);
  });

  it('AC8 (SCRUM-199): matchId ajeno o inexistente → 404; partido no jugado → 422; jugador → 403', async () => {
    const matchId = await insertMatch(world, { status: 'confirmado' });

    const foreign = await post(neighbor, { body: 'hola', audience: { type: 'comuna', id: 'nunoa' }, matchId });
    expect(foreign.status).toBe(404);
    const missing = await post(world.proposer, { body: 'hola', audience: { type: 'comuna', id: 'nunoa' }, matchId: 'no-existe' });
    expect(missing.status).toBe(404);
    // Desde SCRUM-199 ya no se adjunta un partido próximo: solo el resultado de uno jugado.
    const upcoming = await post(world.proposer, { body: '¡Se viene!', audience: { type: 'comuna', id: 'nunoa' }, matchId });
    expect(upcoming.status).toBe(422);
    expect(upcoming.body.errors[0].code).toBe('MATCH_NOT_PLAYED');
    const player = await post(world.rivalPlayer, { body: '¡Se viene!', audience: { type: 'team', id: world.rivalTeamId }, matchId });
    expect(player.status).toBe(403);
    expect(player.body.errors[0].code).toBe('NOT_MATCH_CAPTAIN');
    expect(await prisma.post.count()).toBe(0);
  });

  it('AC9: la publicación 11 en un minuto → 429 (por usuario)', async () => {
    for (let i = 0; i < 10; i += 1) {
      const res = await post(world.proposer, { body: `post ${i}`, audience: { type: 'comuna', id: 'nunoa' } });
      expect(res.status).toBe(201);
    }
    const eleventh = await post(world.proposer, { body: 'once', audience: { type: 'comuna', id: 'nunoa' } });
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.status).toBe('error');

    const other = await post(neighbor, { body: 'yo sí', audience: { type: 'comuna', id: 'nunoa' } });
    expect(other.status).toBe(201);
  });

  it('AC10: ninguna respuesta incluye email ni claves fuera del contrato', async () => {
    // createUser usa el email como nombre: se cambia para poder buscar el email en la respuesta.
    await prisma.user.update({ where: { id: world.proposer.id }, data: { nombre: 'Capitán U' } });
    // SCRUM-199: solo se adjunta un partido cerrado como jugado.
    const matchId = await insertMatch(world, { status: 'confirmado', startAt: new Date('2026-02-01T12:00:00.000Z') });
    await prisma.match.update({
      where: { id: matchId },
      data: { closureStatus: 'jugado', resultHome: 1, resultAway: 0, closedAt: new Date('2026-02-01T14:00:00.000Z') },
    });
    const created = await post(world.proposer, { body: 'hola', audience: { type: 'team', id: world.proposerTeamId }, matchId });
    expect(created.status).toBe(201);
    const list = await feed(world.proposer);
    for (const view of [created.body.data, list.body.data.items[0]]) {
      expect(Object.keys(view).sort()).toEqual(
        ['audience', 'author', 'canDelete', 'cheeredByMe', 'cheersCount', 'commentsCount', 'createdAt', 'body', 'id', 'match'].sort(),
      );
      expect(Object.keys(view.author).sort()).toEqual(['id', 'nombre']);
      expect(view.author).toEqual({ id: world.proposer.id, nombre: 'Capitán U' });
      expect(JSON.stringify(view)).not.toContain(world.proposer.email);
      expect(JSON.stringify(view)).not.toMatch(/"email"/);
    }
  });

  it('contadores: cheersCount, cheeredByMe y commentsCount salen de la misma consulta', async () => {
    const postId = await insertPost({ authorId: world.proposer.id, comunaId: 'nunoa' });
    await prisma.postCheer.createMany({ data: [{ postId, userId: neighbor.id }, { postId, userId: world.proposer.id }] });
    await prisma.postComment.create({ data: { postId, authorId: neighbor.id, body: 'buena' } });

    const mine = (await feed(neighbor)).body.data.items[0];
    expect(mine).toMatchObject({ cheersCount: 2, cheeredByMe: true, commentsCount: 1, canDelete: false });
    await prisma.postCheer.deleteMany({ where: { userId: neighbor.id } });
    expect((await feed(neighbor)).body.data.items[0]).toMatchObject({ cheersCount: 1, cheeredByMe: false });
  });

  it('401 sin sesión en los tres endpoints', async () => {
    expect((await request(app).get('/api/posts')).status).toBe(401);
    expect((await request(app).post('/api/posts').send({ body: 'x', audience: { type: 'comuna', id: 'nunoa' } })).status).toBe(401);
    expect((await request(app).delete('/api/posts/abc')).status).toBe(401);
    expect(await prisma.post.count()).toBe(0);
  });

  it('CHECK posts_audience_check: la base rechaza audiencias incoherentes', async () => {
    const attempts = [
      { audienceType: 'comuna', comunaId: null, teamId: null },
      { audienceType: 'comuna', comunaId: 'nunoa', teamId: world.proposerTeamId },
      { audienceType: 'team', comunaId: 'nunoa', teamId: null },
      { audienceType: 'otro', comunaId: 'nunoa', teamId: null },
    ];
    for (const attempt of attempts) {
      await expect(
        prisma.post.create({ data: { authorId: world.proposer.id, body: 'x', ...attempt } }),
      ).rejects.toThrow(/posts_audience_check/);
    }
    await expect(
      prisma.post.create({ data: { authorId: world.proposer.id, body: '   ', audienceType: 'comuna', comunaId: 'nunoa' } }),
    ).rejects.toThrow(/posts_body_not_blank/);
    expect(await prisma.post.count()).toBe(0);
  });

  it('FKs: borrar el equipo borra sus posts; borrar el partido deja match = null', async () => {
    const matchId = await insertMatch(world);
    const teamPost = await insertPost({ authorId: world.proposer.id, teamId: world.proposerTeamId });
    const comunaPost = await prisma.post.create({
      data: { authorId: world.proposer.id, body: 'x', audienceType: 'comuna', comunaId: 'nunoa', matchId },
    });
    await prisma.match.delete({ where: { id: matchId } });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: comunaPost.id } })).matchId).toBeNull();
    await prisma.team.delete({ where: { id: world.proposerTeamId } });
    expect(await prisma.post.findUnique({ where: { id: teamPost } })).toBeNull();
  });

  describe('SCRUM-176: textos invisibles, bidi y NUL', () => {
    const audience = { type: 'comuna', id: 'nunoa' };

    it('AC1–AC3: solo ZWSP, ZWSP+espacios, solo RLO, RLO dentro de texto y NUL → 400 sin fila', async () => {
      for (const body of ['\u200B', ' \u200B \u200B ', '\u202E', 'hola \u202Emundo', '\u2067x\u2069']) {
        const res = await post(world.proposer, { body, audience });
        expect(res.status).toBe(400);
        expect(res.body.errors).toEqual([{ field: 'body', message: expect.any(String) }]);
      }
      // NUL lo rechaza validateText (el parser JSON no tiene reviver: G4 de SCRUM-176).
      const nul = await post(world.proposer, { body: 'hola\u0000mundo', audience });
      expect(nul.status).toBe(400);
      expect(nul.body.errors).toEqual([{ field: 'body', message: expect.any(String) }]);
      expect(await prisma.post.count()).toBe(0);
    });

    it('AC5: emojis, tildes/ñ, emoji con ZWJ y saltos de línea siguen publicándose (201)', async () => {
      const texts = [
        '¿Alguien para una pichanga? 😀',
        'Ñuñoa: partido el sábado, ¡vengan con canilleras!',
        'Familia futbolera 👨\u200D👩\u200D👧',
        'Línea 1\nLínea 2\r\nLínea 3',
      ];
      for (const body of texts) {
        const res = await post(world.proposer, { body, audience });
        expect(res.status).toBe(201);
        expect(res.body.data.body).toBe(body);
      }
      const stored = await prisma.post.findMany({ select: { body: true } });
      expect(stored.map((row) => row.body).sort()).toEqual([...texts].sort());
    });

    it('AC6 (slice B): NUL en strings de otros endpoints que escriben texto → 400 (22021 mapeado), no 500; sin NUL → igual que antes', async () => {
      const before = await prisma.team.count();
      const bad = await request(app)
        .post('/api/teams')
        .set('Authorization', bearerFor(neighbor))
        .send({ name: 'Los\u0000Cracks', sport: 'futbol' });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ status: 'error', message: INVALID_TEXT_MESSAGE });
      expect(await prisma.team.count()).toBe(before);

      const ok = await request(app)
        .post('/api/teams')
        .set('Authorization', bearerFor(neighbor))
        .send({ name: 'Los Cracks', sport: 'futbol' });
      expect(ok.status).toBe(201);
      expect(await prisma.team.count()).toBe(before + 1);

      // Segundo endpoint que escribe texto: PATCH del equipo (dentro de su transacción).
      const patch = await request(app)
        .patch(`/api/teams/${ok.body.data.id}`)
        .set('Authorization', bearerFor(neighbor))
        .send({ name: 'Los\u0000Cracks 2' });
      expect(patch.status).toBe(400);
      expect(patch.body).toEqual({ status: 'error', message: INVALID_TEXT_MESSAGE });
      expect((await prisma.team.findUniqueOrThrow({ where: { id: ok.body.data.id } })).name).toBe('Los Cracks');

      // Sin sesión: el email del login llega a la consulta → 400, no 500.
      const login = await request(app)
        .post('/api/auth/login')
        .set('Origin', 'http://localhost:5173')
        .send({ email: 'a\u0000b@int.fenix.test', password: 'x'.repeat(12) });
      expect(login.status).toBe(400);
      expect(login.body).toEqual({ status: 'error', message: INVALID_TEXT_MESSAGE });
    });

    it('forma del 22021 fijada contra PG17 (P2039 del ORM, P2010 de $queryRaw): si un upgrade la cambia, este test se rompe', async () => {
      const orm = await prisma.user
        .create({ data: { email: 'n\u0000@int.fenix.test', passwordHash: 'x', nombre: 'n' } })
        .catch((err: unknown) => err);
      expect(orm).toMatchObject({ code: 'P2039', meta: { driverAdapterError: { cause: { originalCode: '22021' } } } });
      expect(mapPrismaError(orm)?.status).toBe(400);
      const raw = await prisma.$queryRaw`SELECT ${'a\u0000'}::text AS t`.catch((err: unknown) => err);
      expect(raw).toMatchObject({ code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '22021' } } } });
      expect(mapPrismaError(raw)?.status).toBe(400);
    });
  });

  it('índices del contrato existen', async () => {
    const rows = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
      SELECT indexname, indexdef FROM pg_indexes
      WHERE tablename IN ('posts', 'post_comments', 'post_cheers') ORDER BY indexname`;
    const defs = Object.fromEntries(rows.map((r) => [r.indexname, r.indexdef]));
    expect(defs.posts_comunaId_createdAt_id_idx).toContain('("comunaId", "createdAt" DESC, id DESC)');
    expect(defs.posts_teamId_createdAt_id_idx).toContain('("teamId", "createdAt" DESC, id DESC)');
    expect(defs.posts_authorId_idx).toContain('("authorId")');
    expect(defs.post_comments_postId_createdAt_id_idx).toContain('("postId", "createdAt", id)');
    expect(defs.post_cheers_pkey).toContain('("postId", "userId")');
  });
});
