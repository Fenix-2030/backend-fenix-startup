import request from 'supertest';
import { prisma } from '../../../src/config/prisma';
import {
  CANNOT_DELETE_POST_MESSAGE,
  MATCH_NOT_PLAYED_MESSAGE,
  NOT_MATCH_CAPTAIN_MESSAGE,
  NOT_IN_AUDIENCE_MESSAGE,
  OFFENSIVE_CONTENT_MESSAGE,
  POST_NOT_FOUND_MESSAGE,
  afterCursorWhere,
  visibilityWhere,
} from '../../../src/modules/posts/service';
import { authenticatedUserId } from '../../../src/modules/posts/routes';
import { canDeletePost, toPostView, type PostRow } from '../../../src/modules/posts/serialization';
import { decodeCursor, encodeCursor } from '../../../src/modules/posts/validation';
import { ApiError } from '../../../src/utils/httpError';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

/**
 * SCRUM-170 · capa HTTP y servicio del Muro con Prisma stubbeado. Las
 * consultas reales (visibilidad, cursor, CHECK, contadores) se prueban en
 * tests/integration/posts.int.test.ts contra Postgres 17.
 */
const CREATED_AT = new Date('2026-11-12T20:00:00.000Z');

function row(overrides: Partial<PostRow> = {}): PostRow {
  return {
    id: 'cpost1',
    body: 'hola',
    createdAt: CREATED_AT,
    authorId: 'author',
    audienceType: 'comuna',
    author: { id: 'author', nombre: 'Autora' },
    comuna: { id: 'nunoa', nombre: 'Ñuñoa' },
    team: null,
    match: null,
    cheers: [],
    _count: { cheers: 0, comments: 0 },
    ...overrides,
  } as PostRow;
}

describe('Muro: publicaciones (SCRUM-170)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    jest.restoreAllMocks();
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo');
    jest.spyOn(prisma.userComuna, 'findMany').mockResolvedValue([{ comunaId: 'nunoa' }] as never);
    jest.spyOn(prisma.teamMember, 'findMany').mockResolvedValue([{ teamId: 'cteam1' }] as never);
  });

  describe('serialización', () => {
    it('PostView de comuna: shape exacto, Comuna.nombre → name, sin email', () => {
      expect(toPostView(row({ cheers: [{ userId: 'viewer' }], _count: { cheers: 3, comments: 2 } }), 'viewer')).toEqual({
        id: 'cpost1',
        body: 'hola',
        createdAt: '2026-11-12T20:00:00.000Z',
        author: { id: 'author', nombre: 'Autora' },
        audience: { type: 'comuna', comuna: { id: 'nunoa', name: 'Ñuñoa' } },
        match: null,
        cheersCount: 3,
        cheeredByMe: true,
        commentsCount: 2,
        canDelete: false,
      });
    });

    it('PostView de equipo: canDelete para el capitán; partido con lados y legado (null)', () => {
      const match = {
        id: 'cmatch',
        status: 'confirmado',
        startAt: new Date('2026-12-01T22:00:00.000Z'),
        endAt: new Date('2026-12-01T23:00:00.000Z'),
        closureStatus: 'jugado' as string | null,
        resultHome: 3 as number | null,
        resultAway: 1 as number | null,
        venue: { id: 'cvenue', name: 'Cancha' },
        teams: [
          { side: 'rival' as string | null, team: { id: 'cteam2', name: 'B' } },
          { side: 'proponente' as string | null, team: { id: 'cteam1', name: 'A' } },
        ],
      };
      const teamRow = row({
        audienceType: 'team',
        comuna: null,
        team: { id: 'cteam1', name: 'A', members: [{ userId: 'viewer' }] },
        match,
      });
      const view = toPostView(teamRow, 'viewer');
      expect(view.audience).toEqual({ type: 'team', team: { id: 'cteam1', name: 'A' } });
      expect(view.canDelete).toBe(true);
      expect(view.match).toEqual({
        // SCRUM-199 (contrato §4): home = proponente, away = rival; marcador leído del partido.
        id: 'cmatch',
        home: { teamId: 'cteam1', name: 'A' },
        away: { teamId: 'cteam2', name: 'B' },
        result: { home: 3, away: 1 },
        playedAt: '2026-12-01T22:00:00.000Z',
        venueName: 'Cancha',
        // SCRUM-170 (deprecado, compatibilidad con el frontend desplegado).
        status: 'confirmado',
        startAt: '2026-12-01T22:00:00.000Z',
        endAt: '2026-12-01T23:00:00.000Z',
        venue: { id: 'cvenue', name: 'Cancha' },
        teams: { proponente: { id: 'cteam1', name: 'A' }, rival: { id: 'cteam2', name: 'B' } },
      });

      const legacy = toPostView(row({ match: { ...match, teams: [{ side: null, team: { id: 'x', name: 'X' } }] } }), 'author');
      expect(legacy.match?.teams).toEqual({ proponente: null, rival: null });
      expect(legacy.match).toMatchObject({ home: null, away: null });
      expect(legacy.canDelete).toBe(true);

      // Publicación anterior a SCRUM-199 con un partido que no se cerró como jugado: result null.
      for (const closure of [
        { closureStatus: null, resultHome: null, resultAway: null },
        { closureStatus: 'no_jugado', resultHome: null, resultAway: null },
      ]) {
        expect(toPostView(row({ match: { ...match, ...closure } }), 'author').match?.result).toBeNull();
      }
    });

    it('jugador (members filtrado vacío) no puede borrar; audiencia inconsistente lanza', () => {
      expect(toPostView(row({ audienceType: 'team', comuna: null, team: { id: 't', name: 'T', members: [] } }), 'v').canDelete).toBe(false);
      expect(() => toPostView(row({ audienceType: 'team', team: null }), 'v')).toThrow(/audiencia inconsistente/);
      expect(() => toPostView(row({ audienceType: 'comuna', comuna: null }), 'v')).toThrow(/audiencia inconsistente/);
      expect(canDeletePost({ authorId: 'a', audienceType: 'team', team: null }, 'v')).toBe(false);
    });
  });

  describe('where de visibilidad y cursor', () => {
    const audience = { comunaIds: ['nunoa'], teamIds: ['cteam1'] };

    it('all = OR comuna/equipo; team y comunas filtran uno solo', () => {
      expect(visibilityWhere(audience)).toEqual({ OR: [{ comunaId: { in: ['nunoa'] } }, { teamId: { in: ['cteam1'] } }] });
      expect(visibilityWhere(audience, 'team')).toEqual({ teamId: { in: ['cteam1'] } });
      expect(visibilityWhere(audience, 'comunas')).toEqual({ comunaId: { in: ['nunoa'] } });
    });

    it('cursor: createdAt menor, o igual con id menor (desempate estable)', () => {
      expect(afterCursorWhere({ createdAt: CREATED_AT, id: 'c5' })).toEqual({
        OR: [{ createdAt: { lt: CREATED_AT } }, { createdAt: CREATED_AT, id: { lt: 'c5' } }],
      });
    });
  });

  describe('GET /api/posts', () => {
    it('200 con items y nextCursor del último de la página; pide limit+1 con el where de visibilidad', async () => {
      const findMany = jest
        .spyOn(prisma.post, 'findMany')
        .mockResolvedValue([row({ id: 'c3' }), row({ id: 'c2' }), row({ id: 'c1' })] as never);

      const res = await request(app).get('/api/posts?limit=2&filter=comunas').set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.items.map((p: { id: string }) => p.id)).toEqual(['c3', 'c2']);
      expect(decodeCursor(res.body.data.nextCursor)).toEqual({ createdAt: CREATED_AT, id: 'c2' });
      const args = findMany.mock.calls[0][0] as Record<string, unknown>;
      expect(args.take).toBe(3);
      expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
      expect(args.where).toEqual({ AND: [{ comunaId: { in: ['nunoa'] } }] });
    });

    it('con cursor agrega la condición; última página → nextCursor null', async () => {
      const findMany = jest.spyOn(prisma.post, 'findMany').mockResolvedValue([row()] as never);
      const cursor = encodeCursor({ createdAt: CREATED_AT, id: 'c9' });

      const res = await request(app).get(`/api/posts?cursor=${cursor}`).set('Authorization', bearer(me));

      expect(res.status).toBe(200);
      expect(res.body.data.nextCursor).toBeNull();
      const args = findMany.mock.calls[0][0] as { where: { AND: unknown[] }; take: number };
      expect(args.take).toBe(21);
      expect(args.where.AND).toHaveLength(2);
    });

    it('400 con query inválida o cursor corrupto, sin tocar la base', async () => {
      const findMany = jest.spyOn(prisma.post, 'findMany');
      for (const query of ['?limit=51', '?cursor=xyz', '?filter=nope', '?page=2']) {
        const res = await request(app).get(`/api/posts${query}`).set('Authorization', bearer(me));
        expect(res.status).toBe(400);
        expect(res.body.status).toBe('error');
      }
      expect(findMany).not.toHaveBeenCalled();
    });

    it('401 sin token', async () => {
      expect((await request(app).get('/api/posts')).status).toBe(401);
    });
  });

  describe('POST /api/posts', () => {
    const body = { body: 'pichanga?', audience: { type: 'comuna', id: 'nunoa' } };

    it('201 PostView; crea con la audiencia correcta', async () => {
      jest.spyOn(prisma.userComuna, 'count').mockResolvedValue(1 as never);
      const create = jest.spyOn(prisma.post, 'create').mockResolvedValue(row({ authorId: me.id }) as never);

      const res = await request(app).post('/api/posts').set('Authorization', bearer(me)).send(body);

      expect(res.status).toBe(201);
      expect(res.body.data.canDelete).toBe(true);
      expect((create.mock.calls[0][0] as { data: unknown }).data).toEqual({
        authorId: me.id,
        body: 'pichanga?',
        audienceType: 'comuna',
        comunaId: 'nunoa',
        teamId: null,
        matchId: null,
      });
    });

    it('equipo: exige membresía en equipo no archivado', async () => {
      const memberCount = jest.spyOn(prisma.teamMember, 'count').mockResolvedValue(1 as never);
      const create = jest.spyOn(prisma.post, 'create').mockResolvedValue(
        row({ audienceType: 'team', comuna: null, team: { id: 'cteam1', name: 'A', members: [] } }) as never,
      );

      const res = await request(app)
        .post('/api/posts')
        .set('Authorization', bearer(me))
        .send({ body: 'vamos', audience: { type: 'team', id: 'cteam1' } });

      expect(res.status).toBe(201);
      expect(memberCount).toHaveBeenCalledWith({ where: { userId: me.id, teamId: 'cteam1', team: { archived: false } } });
      expect((create.mock.calls[0][0] as { data: { teamId: string; comunaId: null } }).data).toMatchObject({
        audienceType: 'team',
        teamId: 'cteam1',
        comunaId: null,
        matchId: null,
      });
    });

    it('403 NOT_IN_AUDIENCE (comuna y equipo)', async () => {
      jest.spyOn(prisma.userComuna, 'count').mockResolvedValue(0 as never);
      jest.spyOn(prisma.teamMember, 'count').mockResolvedValue(0 as never);
      const create = jest.spyOn(prisma.post, 'create');

      for (const audience of [{ type: 'comuna', id: 'maipu' }, { type: 'team', id: 'cteam9' }]) {
        const res = await request(app).post('/api/posts').set('Authorization', bearer(me)).send({ body: 'x', audience });
        expect(res.status).toBe(403);
        expect(res.body).toEqual({
          status: 'error',
          message: NOT_IN_AUDIENCE_MESSAGE,
          errors: [{ field: 'audience', code: 'NOT_IN_AUDIENCE', message: NOT_IN_AUDIENCE_MESSAGE }],
        });
      }
      expect(create).not.toHaveBeenCalled();
    });

    describe('SCRUM-199: partido adjunto (próximo como siempre, o resultado de uno jugado)', () => {
      const teams = [
        { teamId: 'cteamA', side: 'proponente' },
        { teamId: 'cteamB', side: 'rival' },
      ];
      type StubMatch = { status: string; closureStatus: string | null; teams: { teamId: string; side: string | null }[] };

      function stubMatch(match: StubMatch | null, inTx: { closureStatus: string | null } | null = match) {
        const find = jest.spyOn(prisma.match, 'findUnique');
        find.mockResolvedValueOnce(match as never);
        find.mockResolvedValueOnce(inTx as never);
        return find;
      }

      function stubMemberships(rows: { teamId: string; role: string }[], locked: { role: string }[] = [{ role: 'capitan' }]) {
        jest.spyOn(prisma.teamMember, 'findMany').mockImplementation((async (args: { where: { teamId?: unknown } }) =>
          args.where.teamId && typeof args.where.teamId === 'object' ? rows : [{ teamId: 'cteam1' }]) as never);
        return jest.spyOn(prisma, '$queryRaw').mockResolvedValue(locked as never);
      }

      function stubReports(count: number) {
        return jest.spyOn(prisma.matchResultReport, 'count').mockResolvedValue(count as never);
      }

      function reset() {
        jest.restoreAllMocks();
        jest.spyOn(prisma.userComuna, 'count').mockResolvedValue(1 as never);
      }

      function send(payload: object) {
        return request(app).post('/api/posts').set('Authorization', bearer(me)).send(payload);
      }

      beforeEach(() => {
        reset();
      });

      it('partido no cerrado (propuesto, confirmado, cancelado): basta ser miembro, sin transacción; jugador incluido', async () => {
        for (const status of ['propuesto', 'confirmado', 'cancelado', 'rechazado']) {
          reset();
          stubMatch({ status, closureStatus: null, teams });
          const lock = stubMemberships([{ teamId: 'cteamA', role: 'jugador' }]);
          stubReports(1);
          const create = jest.spyOn(prisma.post, 'create').mockResolvedValue(row({ authorId: me.id }) as never);
          const res = await send({ ...body, matchId: 'cmatch1' });
          expect({ status, code: res.status }).toEqual({ status, code: 201 });
          expect(lock).not.toHaveBeenCalled();
          expect((create.mock.calls[0][0] as { data: { matchId: string } }).data.matchId).toBe('cmatch1');
        }
      });

      it('partido no jugado sin texto → 400 de body (el texto solo es opcional en un resultado)', async () => {
        stubMatch({ status: 'confirmado', closureStatus: null, teams });
        stubMemberships([{ teamId: 'cteamA', role: 'capitan' }]);
        const create = jest.spyOn(prisma.post, 'create');
        const res = await send({ audience: { type: 'comuna', id: 'nunoa' }, matchId: 'cmatch1' });
        expect(res.status).toBe(400);
        expect(res.body.errors).toEqual([{ field: 'body', message: expect.any(String) }]);
        expect(create).not.toHaveBeenCalled();
      });

      it('capitán de un partido jugado → 201 en UNA transacción con lock de su membresía; texto opcional', async () => {
        stubMatch({ status: 'confirmado', closureStatus: 'jugado', teams });
        const lock = stubMemberships([{ teamId: 'cteamA', role: 'capitan' }]);
        const create = jest.spyOn(prisma.post, 'create').mockResolvedValue(row({ authorId: me.id }) as never);

        const res = await send({ audience: { type: 'comuna', id: 'nunoa' }, matchId: 'cmatch1' });

        expect(res.status).toBe(201);
        expect(lock).toHaveBeenCalledTimes(1);
        expect((create.mock.calls[0][0] as { data: unknown }).data).toEqual({
          authorId: me.id,
          body: '',
          audienceType: 'comuna',
          comunaId: 'nunoa',
          teamId: null,
          matchId: 'cmatch1',
        });
      });

      it('partido inexistente o de equipos ajenos → 404 sin revelar cuál', async () => {
        const create = jest.spyOn(prisma.post, 'create');
        stubMatch(null);
        stubMemberships([]);
        const missing = await send({ ...body, matchId: 'cnope' });
        reset();
        stubMatch({ status: 'confirmado', closureStatus: 'jugado', teams });
        stubMemberships([]);
        const foreign = await send({ ...body, matchId: 'cforeign' });

        for (const res of [missing, foreign]) {
          expect(res.status).toBe(404);
          expect(res.body.errors).toEqual([{ field: 'matchId', message: 'Partido no encontrado' }]);
        }
        expect(missing.body).toEqual(foreign.body);
        expect(create).not.toHaveBeenCalled();
      });

      it('partido jugado: jugador (no capitán) o capitán de un legado sin lados → 403 NOT_MATCH_CAPTAIN', async () => {
        const create = jest.spyOn(prisma.post, 'create');
        stubMatch({ status: 'confirmado', closureStatus: 'jugado', teams });
        stubMemberships([{ teamId: 'cteamA', role: 'jugador' }]);
        const player = await send({ ...body, matchId: 'cm' });
        reset();
        stubMatch({
          status: 'confirmado',
          closureStatus: 'jugado',
          teams: [{ teamId: 'cteamA', side: null }, { teamId: 'cteamB', side: null }],
        });
        stubMemberships([{ teamId: 'cteamA', role: 'capitan' }]);
        const legacy = await send({ ...body, matchId: 'cm' });

        for (const res of [player, legacy]) {
          expect(res.status).toBe(403);
          expect(res.body.errors).toEqual([
            { field: 'matchId', code: 'NOT_MATCH_CAPTAIN', message: NOT_MATCH_CAPTAIN_MESSAGE },
          ]);
        }
        expect(create).not.toHaveBeenCalled();
      });

      it('cerrado como "no se jugó" o en disputa (confirmado con 2 reportes sin cierre) → 422 MATCH_NOT_PLAYED', async () => {
        const create = jest.spyOn(prisma.post, 'create');
        const cases: [StubMatch, number][] = [
          [{ status: 'confirmado', closureStatus: 'no_jugado', teams }, 0],
          [{ status: 'confirmado', closureStatus: null, teams }, 2],
        ];
        for (const [match, reports] of cases) {
          reset();
          stubMatch(match);
          stubMemberships([{ teamId: 'cteamB', role: 'capitan' }]);
          stubReports(reports);
          const res = await send({ ...body, matchId: 'cm' });
          expect(res.status).toBe(422);
          expect(res.body).toEqual({
            status: 'error',
            message: MATCH_NOT_PLAYED_MESSAGE,
            errors: [{ field: 'matchId', code: 'MATCH_NOT_PLAYED', message: MATCH_NOT_PLAYED_MESSAGE }],
          });
        }
        expect(create).not.toHaveBeenCalled();
      });

      it('bajo lock: destituido entre el pre-chequeo y la transacción → 403; partido borrado → 404', async () => {
        const create = jest.spyOn(prisma.post, 'create');
        const played: StubMatch = { status: 'confirmado', closureStatus: 'jugado', teams };
        stubMatch(played);
        stubMemberships([{ teamId: 'cteamA', role: 'capitan' }], [{ role: 'jugador' }]);
        expect((await send({ ...body, matchId: 'cm' })).status).toBe(403);

        reset();
        stubMatch(played, null);
        stubMemberships([{ teamId: 'cteamA', role: 'capitan' }]);
        expect((await send({ ...body, matchId: 'cm' })).status).toBe(404);

        reset();
        stubMatch(played, { closureStatus: 'no_jugado' });
        stubMemberships([{ teamId: 'cteamA', role: 'capitan' }]);
        expect((await send({ ...body, matchId: 'cm' })).status).toBe(422);
        expect(create).not.toHaveBeenCalled();
      });

      it('con partido el texto, si viene, pasa por el filtro de groserías', async () => {
        const find = jest.spyOn(prisma.match, 'findUnique');
        const res = await send({ ...body, body: 'aweonao', matchId: 'cm' });
        expect(res.status).toBe(422);
        expect(res.body.errors[0].code).toBe('OFFENSIVE_CONTENT');
        expect(find).not.toHaveBeenCalled();
      });
    });

    it('422 OFFENSIVE_CONTENT con el texto exacto del contrato, antes de tocar la base', async () => {
      const count = jest.spyOn(prisma.userComuna, 'count');
      const res = await request(app).post('/api/posts').set('Authorization', bearer(me)).send({ ...body, body: 'aweonao' });

      expect(res.status).toBe(422);
      expect(res.body).toEqual({
        status: 'error',
        message: OFFENSIVE_CONTENT_MESSAGE,
        errors: [{ field: 'body', code: 'OFFENSIVE_CONTENT', message: OFFENSIVE_CONTENT_MESSAGE }],
      });
      expect(OFFENSIVE_CONTENT_MESSAGE).toBe('Eso no se publica. Se comenta como en la cancha: con respeto y sin funar a nadie.');
      expect(count).not.toHaveBeenCalled();
    });

    it('400 con clave desconocida (p. ej. foto, fuera de v1)', async () => {
      const res = await request(app).post('/api/posts').set('Authorization', bearer(me)).send({ ...body, photoUrl: 'https://x' });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'photoUrl', message: 'Campo no reconocido' }]);
    });

    it('429 en la publicación 11 del minuto, por usuario', async () => {
      jest.spyOn(prisma.userComuna, 'count').mockResolvedValue(1 as never);
      jest.spyOn(prisma.post, 'create').mockResolvedValue(row() as never);
      for (let i = 0; i < 10; i += 1) {
        expect((await request(app).post('/api/posts').set('Authorization', bearer(me)).send(body)).status).toBe(201);
      }
      const limited = await request(app).post('/api/posts').set('Authorization', bearer(me)).send(body);
      expect(limited.status).toBe(429);
      expect(limited.body.status).toBe('error');

      const other = await seedUser('otra@fenix.app', 'Otra');
      expect((await request(app).post('/api/posts').set('Authorization', bearer(other)).send(body)).status).toBe(201);
    });

    it('401 sin token (el rate limit no cuenta requests sin sesión)', async () => {
      expect((await request(app).post('/api/posts').send(body)).status).toBe(401);
    });
  });

  describe('DELETE /api/posts/:postId', () => {
    it('204 para el autor; borra con deleteMany por id', async () => {
      const findFirst = jest
        .spyOn(prisma.post, 'findFirst')
        .mockResolvedValue({ authorId: me.id, audienceType: 'comuna', team: null } as never);
      const deleteMany = jest.spyOn(prisma.post, 'deleteMany').mockResolvedValue({ count: 1 } as never);

      const res = await request(app).delete('/api/posts/cpost1').set('Authorization', bearer(me));

      expect(res.status).toBe(204);
      expect((findFirst.mock.calls[0][0] as { where: unknown }).where).toEqual({
        AND: [{ id: 'cpost1' }, { OR: [{ comunaId: { in: ['nunoa'] } }, { teamId: { in: ['cteam1'] } }] }],
      });
      expect(deleteMany).toHaveBeenCalledWith({ where: { id: 'cpost1' } });
    });

    it('204 para el capitán del equipo', async () => {
      jest
        .spyOn(prisma.post, 'findFirst')
        .mockResolvedValue({ authorId: 'otro', audienceType: 'team', team: { members: [{ userId: me.id }] } } as never);
      jest.spyOn(prisma.post, 'deleteMany').mockResolvedValue({ count: 1 } as never);
      expect((await request(app).delete('/api/posts/cpost1').set('Authorization', bearer(me))).status).toBe(204);
    });

    it('403 si es visible pero no es autor ni capitán', async () => {
      jest
        .spyOn(prisma.post, 'findFirst')
        .mockResolvedValue({ authorId: 'otro', audienceType: 'team', team: { members: [] } } as never);
      const deleteMany = jest.spyOn(prisma.post, 'deleteMany');

      const res = await request(app).delete('/api/posts/cpost1').set('Authorization', bearer(me));

      expect(res.status).toBe(403);
      expect(res.body.message).toBe(CANNOT_DELETE_POST_MESSAGE);
      expect(deleteMany).not.toHaveBeenCalled();
    });

    it('404 si no es visible, o si otro request lo borró antes (count 0)', async () => {
      jest.spyOn(prisma.post, 'findFirst').mockResolvedValueOnce(null as never);
      const notVisible = await request(app).delete('/api/posts/cpost1').set('Authorization', bearer(me));
      expect(notVisible.status).toBe(404);
      expect(notVisible.body.message).toBe(POST_NOT_FOUND_MESSAGE);

      jest.spyOn(prisma.post, 'findFirst').mockResolvedValueOnce({ authorId: me.id, audienceType: 'comuna', team: null } as never);
      jest.spyOn(prisma.post, 'deleteMany').mockResolvedValue({ count: 0 } as never);
      expect((await request(app).delete('/api/posts/cpost1').set('Authorization', bearer(me))).status).toBe(404);
    });

    it('400 con id malformado; 401 sin token', async () => {
      expect((await request(app).delete('/api/posts/a%20b').set('Authorization', bearer(me))).status).toBe(400);
      expect((await request(app).delete('/api/posts/cpost1')).status).toBe(401);
    });
  });

  it('authenticatedUserId es fail-closed sin req.user', () => {
    expect(() => authenticatedUserId({} as never)).toThrow(ApiError);
  });
});
