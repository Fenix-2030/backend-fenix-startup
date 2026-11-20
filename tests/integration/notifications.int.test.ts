import request from 'supertest';
import * as emitter from '../../src/modules/notifications/emitter';
import { notify, notifyTeamCaptain, NOTIFICATION_TYPES } from '../../src/modules/notifications/emitter';
import { NOTIFICATIONS_READ_RATE_LIMIT } from '../../src/modules/notifications/routes';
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
 * SCRUM-195 · Notificaciones contra PostgreSQL real: generación en la misma
 * transacción del evento (y rollback conjunto), "nunca al propio actor",
 * agrupación de "¡Vamos!" (incluida la concurrencia), paginación por cursor,
 * contador, marcar leídas, autorización entre usuarios y ausencia de PII.
 */
describeIntegration('Notificaciones (SCRUM-195, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  let author: IntUser;
  let neighbor: IntUser;
  let postId: string;

  const as = (user: IntUser) => bearerFor(user);
  const list = (user: IntUser, query = '') => request(app).get(`/api/notifications${query}`).set('Authorization', as(user));
  const unread = (user: IntUser) => request(app).get('/api/notifications/unread-count').set('Authorization', as(user));
  const markRead = (user: IntUser, body?: object) => {
    const req = request(app).post('/api/notifications/read').set('Authorization', as(user));
    return body === undefined ? req : req.send(body);
  };
  const cheer = (user: IntUser, id = postId) => request(app).put(`/api/posts/${id}/cheer`).set('Authorization', as(user));
  const uncheer = (user: IntUser, id = postId) => request(app).delete(`/api/posts/${id}/cheer`).set('Authorization', as(user));

  async function neighborOf(email: string, nombre: string): Promise<IntUser> {
    const user = await createUser(email);
    await prisma.user.update({ where: { id: user.id }, data: { nombre } });
    await prisma.userComuna.create({ data: { userId: user.id, comunaId: 'nunoa' } });
    return user;
  }

  function proposeBody(startAt = '2027-03-06T18:00:00.000Z', endAt = '2027-03-06T19:00:00.000Z') {
    return {
      sport: 'futbol',
      venueId: world.venueId,
      startAt,
      endAt,
      proposerTeamId: world.proposerTeamId,
      rivalTeamId: world.rivalTeamId,
    };
  }

  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetDatabase();
    app = createIntegrationApp();
    world = await seedWorld();
    await prisma.user.update({ where: { id: world.proposer.id }, data: { nombre: 'Ulises' } });
    await prisma.user.update({ where: { id: world.rivalCaptain.id }, data: { nombre: 'Rocío' } });
    author = await neighborOf('autora@int.fenix.test', 'Autora');
    neighbor = await neighborOf('vecino@int.fenix.test', 'Vecino');
    postId = (
      await prisma.post.create({ data: { authorId: author.id, body: 'pichanga el sábado?', audienceType: 'comuna', comunaId: 'nunoa' } })
    ).id;
  });

  afterAll(async () => {
    await resetDatabase();
  });

  describe('migración (AC-1)', () => {
    it('la tabla tiene el índice por usuario + fecha, los parciales y los CHECK', async () => {
      const indexes = await prisma.$queryRaw<{ indexname: string; indexdef: string }[]>`
        SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'notifications' ORDER BY indexname`;
      const byName = Object.fromEntries(indexes.map((i) => [i.indexname, i.indexdef]));
      expect(byName.notifications_userId_createdAt_id_idx).toContain('("userId", "createdAt" DESC, id DESC)');
      expect(byName.notifications_cheer_group_key).toMatch(/UNIQUE INDEX.*\("userId", "postId"\) WHERE \(type = 'POST_CHEER'::text\)/);
      expect(byName.notifications_unread_idx).toContain('WHERE ("readAt" IS NULL)');

      await expect(
        prisma.notification.create({ data: { userId: author.id, type: 'POST_COMMENT', category: 'otra' } }),
      ).rejects.toThrow();
      await expect(
        prisma.notification.create({ data: { userId: author.id, type: 'POST_CHEER', category: 'muro', actorCount: 0 } }),
      ).rejects.toThrow();
    });
  });

  describe('desafíos (AC-2)', () => {
    it('proponer → CHALLENGE_RECEIVED solo al capitán rival, con el shape exacto del contrato', async () => {
      const created = await request(app).post('/api/matches').set('Authorization', as(world.proposer)).send(proposeBody());
      expect(created.status).toBe(201);
      const matchId = created.body.data.id as string;

      const res = await list(world.rivalCaptain);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        status: 'success',
        data: {
          items: [
            {
              id: expect.any(String),
              type: 'CHALLENGE_RECEIVED',
              category: 'partidos',
              read: false,
              createdAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
              actor: { name: 'Ulises' },
              actorCount: 1,
              team: { id: world.proposerTeamId, name: 'A' },
              match: {
                id: matchId,
                homeTeamName: 'A',
                awayTeamName: 'B',
                startAt: '2027-03-06T18:00:00.000Z',
                venueName: 'Cancha Int',
              },
              post: null,
              comment: null,
            },
          ],
          nextCursor: null,
        },
      });
      // Nunca al actor, ni a jugadores del rival ni a terceros.
      for (const user of [world.proposer, world.rivalPlayer, world.outsider]) {
        expect((await list(user)).body.data.items).toEqual([]);
      }
      expect(await prisma.notification.count()).toBe(1);
    });

    it('aceptar / rechazar → CHALLENGE_ACCEPTED / CHALLENGE_DECLINED a quien propuso, no a quien responde', async () => {
      const first = await insertMatch(world);
      const second = await insertMatch(world);
      expect((await request(app).post(`/api/matches/${first}/accept`).set('Authorization', as(world.rivalCaptain))).status).toBe(200);
      expect((await request(app).post(`/api/matches/${second}/reject`).set('Authorization', as(world.rivalCaptain))).status).toBe(200);

      const rows = await prisma.notification.findMany({ orderBy: { type: 'asc' } });
      expect(rows.map((r) => ({ type: r.type, userId: r.userId, actorId: r.actorId, matchId: r.matchId, teamId: r.teamId }))).toEqual([
        { type: 'CHALLENGE_ACCEPTED', userId: world.proposer.id, actorId: world.rivalCaptain.id, matchId: first, teamId: world.rivalTeamId },
        { type: 'CHALLENGE_DECLINED', userId: world.proposer.id, actorId: world.rivalCaptain.id, matchId: second, teamId: world.rivalTeamId },
      ]);
      const mine = (await list(world.proposer)).body.data.items;
      expect(mine.map((n: { actor: unknown }) => n.actor)).toEqual([{ name: 'Rocío' }, { name: 'Rocío' }]);
      expect((await list(world.rivalCaptain)).body.data.items).toEqual([]);
    });

    it('una respuesta que no escribe (ya respondido) no genera otra notificación', async () => {
      const matchId = await insertMatch(world);
      await request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', as(world.rivalCaptain));
      const again = await request(app).post(`/api/matches/${matchId}/reject`).set('Authorization', as(world.rivalCaptain));
      expect(again.status).toBe(409);
      expect(await prisma.notification.count()).toBe(1);
    });

    it('si falla la notificación, el evento hace rollback completo (misma transacción)', async () => {
      const boom = jest.spyOn(emitter, 'notify').mockRejectedValue(new Error('boom'));
      const boomCaptain = jest.spyOn(emitter, 'notifyTeamCaptain').mockRejectedValue(new Error('boom'));

      const created = await request(app).post('/api/matches').set('Authorization', as(world.proposer)).send(proposeBody());
      expect(created.status).toBe(500);
      expect(await prisma.match.count()).toBe(0);
      expect(await prisma.matchTeam.count()).toBe(0);

      const matchId = await insertMatch(world);
      const accepted = await request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', as(world.rivalCaptain));
      expect(accepted.status).toBe(500);
      expect((await prisma.match.findUnique({ where: { id: matchId } }))?.status).toBe('propuesto');

      const commented = await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: 'voy' });
      expect(commented.status).toBe(500);
      expect(await prisma.postComment.count()).toBe(0);

      expect((await cheer(neighbor)).status).toBe(500);
      expect(await prisma.postCheer.count()).toBe(0);
      expect(boomCaptain).toHaveBeenCalledTimes(1);
      expect(boom).toHaveBeenCalledTimes(3);
      expect(await prisma.notification.count()).toBe(0);
    });
  });

  describe('comentarios (AC-2)', () => {
    it('comentar → POST_COMMENT al autor con extracto; comentar lo propio no notifica; borrar el comentario la quita', async () => {
      const long = `${'gol '.repeat(30)}fin`;
      const res = await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: long });
      expect(res.status).toBe(201);
      await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(author)).send({ body: 'gracias' });

      const items = (await list(author)).body.data.items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        type: 'POST_COMMENT',
        category: 'muro',
        read: false,
        actor: { name: 'Vecino' },
        actorCount: 1,
        team: null,
        match: null,
        post: { id: postId, excerpt: 'pichanga el sábado?' },
        comment: { id: res.body.data.id },
      });
      expect(Array.from(items[0].comment.excerpt as string).length).toBeLessThanOrEqual(81);
      expect(long.startsWith(items[0].comment.excerpt.slice(0, -1))).toBe(true);
      expect(items[0].comment.excerpt.endsWith('…')).toBe(true);
      expect((await list(neighbor)).body.data.items).toEqual([]);

      await request(app).delete(`/api/posts/${postId}/comments/${res.body.data.id}`).set('Authorization', as(neighbor));
      expect((await list(author)).body.data.items).toEqual([]);
    });
  });

  describe('"¡Vamos!" agrupado (AC-2)', () => {
    it('una sola notificación por publicación con actorCount y último actor; un PUT repetido no cambia nada', async () => {
      const camila = await neighborOf('camila@int.fenix.test', 'Camila');
      await cheer(neighbor);
      await cheer(neighbor);
      await cheer(camila);

      const items = (await list(author)).body.data.items;
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        type: 'POST_CHEER',
        category: 'muro',
        read: false,
        actor: { name: 'Camila' },
        actorCount: 2,
        post: { id: postId, excerpt: 'pichanga el sábado?' },
        comment: null,
      });
      expect(await prisma.notification.count()).toBe(1);
    });

    it('vuelve a quedar sin leer y sube al inicio con un "¡Vamos!" nuevo; el repetido no la reabre', async () => {
      const camila = await neighborOf('camila@int.fenix.test', 'Camila');
      await cheer(neighbor);
      await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: 'voy' });
      expect((await list(author)).body.data.items.map((n: { type: string }) => n.type)).toEqual(['POST_COMMENT', 'POST_CHEER']);
      expect((await markRead(author)).status).toBe(204);
      expect((await unread(author)).body.data.total).toBe(0);

      await cheer(neighbor); // repetido: sigue leída
      expect((await unread(author)).body.data.total).toBe(0);

      await cheer(camila);
      const items = (await list(author)).body.data.items;
      expect(items.map((n: { type: string; read: boolean; actorCount: number }) => [n.type, n.read, n.actorCount])).toEqual([
        ['POST_CHEER', false, 2],
        ['POST_COMMENT', true, 1],
      ]);
      expect((await unread(author)).body.data).toEqual({ total: 1, byCategory: { partidos: 0, muro: 1, equipo: 0 } });
    });

    it('el "¡Vamos!" del propio autor no notifica ni cuenta', async () => {
      await cheer(author);
      expect(await prisma.notification.count()).toBe(0);
      await cheer(neighbor);
      expect((await list(author)).body.data.items[0]).toMatchObject({ actorCount: 1, actor: { name: 'Vecino' } });
      await uncheer(author);
      expect((await list(author)).body.data.items[0]).toMatchObject({ actorCount: 1, actor: { name: 'Vecino' } });
    });

    it('quitar el "¡Vamos!": baja el contador sin reabrir, pasa al actor anterior, y en cero se borra (nunca negativo)', async () => {
      const camila = await neighborOf('camila@int.fenix.test', 'Camila');
      await cheer(neighbor);
      await prisma.postCheer.updateMany({ where: { userId: neighbor.id }, data: { createdAt: new Date('2026-11-01T10:00:00.000Z') } });
      await cheer(camila);
      await markRead(author);

      expect((await uncheer(camila)).body.data).toEqual({ cheersCount: 1, cheeredByMe: false });
      expect((await list(author)).body.data.items[0]).toMatchObject({ actorCount: 1, actor: { name: 'Vecino' }, read: true });

      await uncheer(neighbor);
      const again = await uncheer(neighbor);
      expect(again.status).toBe(200);
      expect(again.body.data).toEqual({ cheersCount: 0, cheeredByMe: false });
      await uncheer(camila);
      expect(await prisma.notification.count()).toBe(0);
      expect((await unread(author)).body.data.total).toBe(0);

      // Un "¡Vamos!" posterior crea una notificación nueva y coherente.
      await cheer(camila);
      expect((await list(author)).body.data.items[0]).toMatchObject({ actorCount: 1, actor: { name: 'Camila' }, read: false });
    });

    it('concurrencia: 8 "¡Vamos!" simultáneos → una fila con actorCount 8; luego 8 retiros simultáneos → ninguna', async () => {
      const fans = await Promise.all(
        Array.from({ length: 8 }, (_, i) => neighborOf(`fan${i}@int.fenix.test`, `Fan ${i}`)),
      );
      const cheers = await Promise.all(fans.map((fan) => cheer(fan)));
      expect(cheers.map((r) => r.status)).toEqual(Array(8).fill(200));
      const rows = await prisma.notification.findMany({ where: { postId, type: 'POST_CHEER' } });
      expect(rows).toHaveLength(1);
      expect(rows[0].actorCount).toBe(8);
      expect(rows[0].userId).toBe(author.id);

      const removed = await Promise.all(fans.map((fan) => uncheer(fan)));
      expect(removed.map((r) => r.status)).toEqual(Array(8).fill(200));
      expect(await prisma.notification.count()).toBe(0);
    });

    it('borrar la publicación borra sus notificaciones (cascade)', async () => {
      await cheer(neighbor);
      await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: 'voy' });
      expect(await prisma.notification.count()).toBe(2);
      expect((await request(app).delete(`/api/posts/${postId}`).set('Authorization', as(author))).status).toBe(204);
      expect(await prisma.notification.count()).toBe(0);
    });
  });

  describe('servicio de emisión: tipos que conectan otras tarjetas', () => {
    it('acepta los 9 tipos del contrato y los 2 de la convocatoria (SCRUM-226) con su categoría; RESULT_* sin actor; nunca al actor', async () => {
      const matchId = await insertMatch(world, { status: 'confirmado' });
      await prisma.$transaction(async (tx) => {
        for (const type of NOTIFICATION_TYPES.filter((t) => t !== 'POST_CHEER')) {
          await notify(tx, { userId: world.proposer.id, type, actorId: type.startsWith('RESULT_') ? null : world.rivalCaptain.id, matchId, teamId: world.proposerTeamId });
        }
        expect(await notify(tx, { userId: world.proposer.id, type: 'TEAM_MEMBER_JOINED', actorId: world.proposer.id })).toBeNull();
        expect(
          await notifyTeamCaptain(tx, world.rivalTeamId, { type: 'TEAM_MEMBER_JOINED', actorId: world.rivalPlayer.id, teamId: world.rivalTeamId }),
        ).toEqual({ id: expect.any(String) });
        expect(
          await notifyTeamCaptain(tx, world.rivalTeamId, { type: 'TEAM_MEMBER_JOINED', actorId: world.rivalCaptain.id, teamId: world.rivalTeamId }),
        ).toBeNull();
      });

      const mine = (await list(world.proposer, '?limit=50')).body.data.items as { type: string; category: string; actor: unknown }[];
      expect(mine).toHaveLength(10);
      expect(Object.fromEntries(mine.map((n) => [n.type, n.category]))).toEqual({
        CHALLENGE_RECEIVED: 'partidos',
        CHALLENGE_ACCEPTED: 'partidos',
        CHALLENGE_DECLINED: 'partidos',
        RESULT_PENDING: 'partidos',
        RESULT_CONFIRMED: 'partidos',
        RESULT_DISPUTED: 'partidos',
        POST_COMMENT: 'muro',
        TEAM_MEMBER_JOINED: 'equipo',
        MATCH_CALLUP: 'partidos',
        MATCH_CALLUP_DECLINED: 'partidos',
      });
      expect(mine.find((n) => n.type === 'RESULT_PENDING')?.actor).toBeNull();
      expect((await unread(world.proposer)).body.data).toEqual({ total: 10, byCategory: { partidos: 8, muro: 1, equipo: 1 } });

      const captain = (await list(world.rivalCaptain)).body.data.items;
      expect(captain).toHaveLength(1);
      expect(captain[0]).toMatchObject({ type: 'TEAM_MEMBER_JOINED', category: 'equipo', team: { id: world.rivalTeamId, name: 'B' } });
    });

    it('si la transacción del evento falla después de notificar, la notificación no queda', async () => {
      await expect(
        prisma.$transaction(async (tx) => {
          await notify(tx, { userId: world.proposer.id, type: 'RESULT_PENDING' });
          throw new Error('rollback');
        }),
      ).rejects.toThrow('rollback');
      expect(await prisma.notification.count()).toBe(0);
    });
  });

  describe('listado, contador y marcar leídas (AC-3, AC-4, AC-5)', () => {
    async function seedMany(): Promise<string[]> {
      const tie = new Date('2026-11-10T12:00:00.000Z');
      const rows = [
        ...Array.from({ length: 4 }, () => ({ type: 'RESULT_PENDING', category: 'partidos', createdAt: tie })),
        { type: 'TEAM_MEMBER_JOINED', category: 'equipo', createdAt: new Date('2026-11-10T11:00:00.000Z') },
        { type: 'POST_COMMENT', category: 'muro', createdAt: new Date('2026-11-10T13:00:00.000Z') },
        { type: 'RESULT_CONFIRMED', category: 'partidos', createdAt: new Date('2026-11-10T14:00:00.000Z') },
      ];
      await prisma.notification.createMany({ data: rows.map((row) => ({ ...row, userId: author.id })) });
      const all = await prisma.notification.findMany({ where: { userId: author.id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
      return all.map((n) => n.id);
    }

    it('pagina por cursor, más nuevas primero, sin saltos ni repetidos (con createdAt empatados)', async () => {
      const expected = await seedMany();
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const res = await list(author, cursor ? `?limit=3&cursor=${cursor}` : '?limit=3');
        expect(res.status).toBe(200);
        expect(res.body.data.items.length).toBeLessThanOrEqual(3);
        seen.push(...res.body.data.items.map((n: { id: string }) => n.id));
        cursor = res.body.data.nextCursor;
        pages += 1;
      } while (cursor !== null && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual(expected);
    });

    it('filtra por category; "todas" equivale a no filtrar; parámetros inválidos → 400', async () => {
      await seedMany();
      const types = async (query: string) => (await list(author, query)).body.data.items.map((n: { type: string }) => n.type);
      expect(await types('?category=muro')).toEqual(['POST_COMMENT']);
      expect(await types('?category=equipo')).toEqual(['TEAM_MEMBER_JOINED']);
      expect(await types('?category=partidos')).toHaveLength(5);
      expect(await types('?category=todas')).toHaveLength(7);
      const paged = await list(author, '?category=partidos&limit=2');
      expect(paged.body.data.items).toHaveLength(2);
      const next = await list(author, `?category=partidos&limit=50&cursor=${paged.body.data.nextCursor}`);
      expect(next.body.data.items).toHaveLength(3);
      expect(next.body.data.nextCursor).toBeNull();

      for (const bad of ['?category=otra', '?limit=0', '?limit=51', '?cursor=%%%', '?userId=x', '?category=muro&category=equipo']) {
        expect((await list(author, bad)).status).toBe(400);
      }
    });

    it('unread-count: total y por categoría; marcar por ids y luego todas es idempotente (204)', async () => {
      const ids = await seedMany();
      expect((await unread(author)).body).toEqual({
        status: 'success',
        data: { total: 7, byCategory: { partidos: 5, muro: 1, equipo: 1 } },
      });

      const byIds = await markRead(author, { ids: [ids[0], ids[1]] });
      expect(byIds.status).toBe(204);
      expect(byIds.body).toEqual({});
      expect((await unread(author)).body.data).toEqual({ total: 5, byCategory: { partidos: 4, muro: 0, equipo: 1 } });
      const firstReadAt = (await prisma.notification.findUnique({ where: { id: ids[0] } }))?.readAt;
      expect(firstReadAt).not.toBeNull();

      expect((await markRead(author, { ids: [ids[0], ids[1]] })).status).toBe(204);
      expect((await prisma.notification.findUnique({ where: { id: ids[0] } }))?.readAt).toEqual(firstReadAt);
      expect((await markRead(author, { ids: [] })).status).toBe(204);
      expect((await unread(author)).body.data.total).toBe(5);

      expect((await markRead(author)).status).toBe(204);
      expect((await markRead(author, {})).status).toBe(204);
      expect((await unread(author)).body.data).toEqual({ total: 0, byCategory: { partidos: 0, muro: 0, equipo: 0 } });
      expect((await list(author)).body.data.items.every((n: { read: boolean }) => n.read)).toBe(true);

      for (const bad of [{ ids: 'x' }, { ids: [1] }, { ids: ['a b'] }, { ids: Array(101).fill('abc') }, { all: true }, [ids[0]]]) {
        expect((await markRead(author, bad)).status).toBe(400);
      }
    });
  });

  describe('autorización y PII (AC-6)', () => {
    it('cada usuario ve, cuenta y marca solo las suyas; sin token → 401', async () => {
      await prisma.notification.createMany({
        data: [
          { userId: author.id, type: 'POST_COMMENT', category: 'muro', actorId: neighbor.id, postId },
          { userId: neighbor.id, type: 'RESULT_PENDING', category: 'partidos' },
        ],
      });
      const mine = await prisma.notification.findFirstOrThrow({ where: { userId: author.id } });
      const theirs = await prisma.notification.findFirstOrThrow({ where: { userId: neighbor.id } });

      const seenByNeighbor = (await list(neighbor)).body.data.items.map((n: { id: string }) => n.id);
      expect(seenByNeighbor).toEqual([theirs.id]);
      expect((await unread(neighbor)).body.data.total).toBe(1);

      // Marcar un id ajeno: 204 sin efecto (no revela si existe); "todas" solo toca las propias.
      expect((await markRead(neighbor, { ids: [mine.id] })).status).toBe(204);
      expect((await prisma.notification.findUnique({ where: { id: mine.id } }))?.readAt).toBeNull();
      expect((await markRead(neighbor)).status).toBe(204);
      expect((await prisma.notification.findUnique({ where: { id: mine.id } }))?.readAt).toBeNull();
      expect((await prisma.notification.findUnique({ where: { id: theirs.id } }))?.readAt).not.toBeNull();
      expect((await unread(author)).body.data.total).toBe(1);

      expect((await request(app).get('/api/notifications')).status).toBe(401);
      expect((await request(app).get('/api/notifications/unread-count')).status).toBe(401);
      expect((await request(app).post('/api/notifications/read')).status).toBe(401);
    });

    it('la respuesta no trae emails ni ids de otras personas', async () => {
      await request(app).post('/api/matches').set('Authorization', as(world.proposer)).send(proposeBody());
      await cheer(neighbor);
      await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: 'voy' });
      for (const [reader, others] of [
        [world.rivalCaptain, [world.proposer]],
        [author, [neighbor]],
      ] as [IntUser, IntUser[]][]) {
        const body = JSON.stringify((await list(reader)).body);
        expect(body).not.toContain('@');
        for (const other of others) {
          expect(body).not.toContain(other.id);
          expect(body).not.toContain(other.email);
        }
        expect(body).not.toContain('passwordHash');
      }
    });

    it('si el destinatario ya no puede ver la publicación o el partido, la referencia va en null', async () => {
      const comment = await request(app).post(`/api/posts/${postId}/comments`).set('Authorization', as(neighbor)).send({ body: 'texto privado' });
      expect(comment.status).toBe(201);
      await prisma.userComuna.deleteMany({ where: { userId: author.id } });
      const hidden = (await list(author)).body.data.items[0];
      expect(hidden).toMatchObject({ type: 'POST_COMMENT', post: null, comment: null, actor: { name: 'Vecino' } });
      expect(JSON.stringify(hidden)).not.toContain('texto privado');

      await request(app).post('/api/matches').set('Authorization', as(world.proposer)).send(proposeBody());
      expect((await list(world.rivalCaptain)).body.data.items[0].match).not.toBeNull();
      await prisma.teamMember.deleteMany({ where: { userId: world.rivalCaptain.id } });
      expect((await list(world.rivalCaptain)).body.data.items[0]).toMatchObject({ type: 'CHALLENGE_RECEIVED', match: null });
    });

    it(`rate limit de lectura: la consulta ${NOTIFICATIONS_READ_RATE_LIMIT + 1} en un minuto → 429 (por usuario)`, async () => {
      for (let i = 0; i < NOTIFICATIONS_READ_RATE_LIMIT; i += 1) {
        const res = i % 2 === 0 ? await unread(neighbor) : await list(neighbor, '?limit=1');
        expect(res.status).toBe(200);
      }
      expect((await unread(neighbor)).status).toBe(429);
      expect((await list(neighbor)).status).toBe(429);
      expect((await unread(author)).status).toBe(200);
    });
  });

  describe('GET /api/posts/:postId (contrato §2)', () => {
    it('200 con la misma forma que el ítem del feed; 404 si no es visible o no existe; 400 id inválido', async () => {
      await cheer(neighbor);
      const feedItem = (await request(app).get('/api/posts').set('Authorization', as(neighbor))).body.data.items[0];
      const one = await request(app).get(`/api/posts/${postId}`).set('Authorization', as(neighbor));
      expect(one.status).toBe(200);
      expect(one.body).toEqual({ status: 'success', data: feedItem });
      expect(one.body.data).toMatchObject({ id: postId, cheersCount: 1, cheeredByMe: true, canDelete: false });
      expect(JSON.stringify(one.body)).not.toContain('@');

      // world.outsider no tiene comunas ni equipos: misma regla de visibilidad del feed.
      expect((await request(app).get(`/api/posts/${postId}`).set('Authorization', as(world.outsider))).status).toBe(404);
      expect((await request(app).get('/api/posts/no-existe').set('Authorization', as(neighbor))).status).toBe(404);
      expect((await request(app).get('/api/posts/a%20b').set('Authorization', as(neighbor))).status).toBe(400);
      expect((await request(app).get(`/api/posts/${postId}`)).status).toBe(401);
    });
  });
});
