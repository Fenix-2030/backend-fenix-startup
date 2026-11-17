import request from 'supertest';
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
 * SCRUM-199 (épica SCRUM-192) contra PostgreSQL REAL:
 * - POST /api/posts con `matchId`: se conserva "Adjuntar partido" (SCRUM-170/180:
 *   miembro de uno de los equipos, texto obligatorio) para todo partido no
 *   cerrado; un partido cerrado como jugado solo lo adjunta un capitán ACTUAL
 *   (texto opcional); en disputa o "no se jugó" → 422.
 * - `match` en el feed y en GET /api/posts/:postId, leído del partido.
 * - migración 20261116230000_posts_match_result (CHECK e índice).
 * - `closure` en los ítems de GET /api/matches (pedido del review de SCRUM-197).
 * Reloj real: los partidos se insertan ya terminados, cada uno en su propio
 * bloque pasado para no chocar con `matches_venue_no_overlap`.
 */
const HOUR = 3600_000;
const PAST_SLOT_BASE_MS = Date.parse('2026-04-01T12:00:00.000Z');
let pastSlotSeq = 0;
function nextPastSlot(): Date {
  const slot = new Date(PAST_SLOT_BASE_MS + pastSlotSeq * 2 * HOUR);
  pastSlotSeq += 1;
  if (slot.getTime() + HOUR >= Date.now()) {
    throw new Error('se agotaron los bloques pasados de la suite');
  }
  return slot;
}

describeIntegration('Muro con resultado (SCRUM-199, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  /** Vecina de Ñuñoa sin equipos. */
  let neighbor: IntUser;
  /** Jugador (no capitán) del equipo proponente. */
  let proposerPlayer: IntUser;

  beforeEach(async () => {
    await resetDatabase();
    world = await seedWorld();
    neighbor = await createUser('vecina199@int.fenix.test');
    proposerPlayer = await createUser('k199@int.fenix.test');
    await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: proposerPlayer.id, role: 'jugador' } });
    await prisma.userComuna.createMany({
      data: [
        { userId: world.proposer.id, comunaId: 'nunoa' },
        { userId: neighbor.id, comunaId: 'nunoa' },
        { userId: world.rivalCaptain.id, comunaId: 'nunoa' },
        { userId: proposerPlayer.id, comunaId: 'nunoa' },
      ],
    });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function post(user: IntUser, body: unknown) {
    return request(app).post('/api/posts').set('Authorization', bearerFor(user)).send(body as object);
  }

  function put(user: IntUser, matchId: string, body: object) {
    return request(app).put(`/api/matches/${matchId}/result`).set('Authorization', bearerFor(user)).send(body);
  }

  /** Partido confirmado y terminado; con `score` se cierra como jugado por la API (dos capitanes). */
  async function finishedMatch(score?: { home: number; away: number }): Promise<string> {
    const matchId = await insertMatch(world, { status: 'confirmado', startAt: nextPastSlot() });
    if (score) {
      expect((await put(world.proposer, matchId, score)).status).toBe(200);
      expect((await put(world.rivalCaptain, matchId, score)).body.data.closure.status).toBe('PLAYED');
    }
    return matchId;
  }

  const comuna = { type: 'comuna', id: 'nunoa' };

  describe('POST /api/posts con matchId', () => {
    it('capitán (de cualquiera de los dos lados) publica el resultado; texto opcional; feed y detalle traen `match`', async () => {
      const matchId = await finishedMatch({ home: 3, away: 1 });
      const match = await prisma.match.findUniqueOrThrow({ where: { id: matchId } });

      const fromHome = await post(world.proposer, { audience: comuna, matchId });
      expect(fromHome.status).toBe(201);
      expect(fromHome.body.data.body).toBe('');
      const expected = {
        id: matchId,
        home: { teamId: world.proposerTeamId, name: 'A' },
        away: { teamId: world.rivalTeamId, name: 'B' },
        result: { home: 3, away: 1 },
        playedAt: match.startAt.toISOString(),
        venueName: 'Cancha Int',
      };
      expect(fromHome.body.data.match).toMatchObject(expected);

      const fromAway = await post(world.rivalCaptain, { body: '  Buen partido  ', audience: comuna, matchId });
      expect(fromAway.status).toBe(201);
      expect(fromAway.body.data.body).toBe('Buen partido');
      // home/away siguen el lado del partido, no el de quien publica.
      expect(fromAway.body.data.match).toMatchObject(expected);

      const feed = await request(app).get('/api/posts').set('Authorization', bearerFor(neighbor));
      expect(feed.status).toBe(200);
      expect(feed.body.data.items).toHaveLength(2);
      for (const item of feed.body.data.items) {
        expect(item.match).toMatchObject(expected);
        // Sin PII: el partido no expone usuarios ni emails.
        expect(JSON.stringify(item.match)).not.toMatch(/email|ownerId|@int\.fenix\.test/);
      }
      const one = await request(app).get(`/api/posts/${fromHome.body.data.id}`).set('Authorization', bearerFor(neighbor));
      expect(one.status).toBe(200);
      expect(one.body.data.match).toEqual(fromHome.body.data.match);
      // Se lee del partido: la fila del post solo guarda el id.
      const row = await prisma.post.findUniqueOrThrow({ where: { id: fromHome.body.data.id } });
      expect(row).toMatchObject({ body: '', matchId });
    });

    it('jugador (no capitán) → 403 NOT_MATCH_CAPTAIN; ajeno e inexistente → 404 idénticos; nada creado', async () => {
      const matchId = await finishedMatch({ home: 0, away: 0 });
      const player = await post(proposerPlayer, { body: '¡Ganamos!', audience: comuna, matchId });
      expect(player.status).toBe(403);
      expect(player.body.errors).toEqual([{ field: 'matchId', code: 'NOT_MATCH_CAPTAIN', message: player.body.message }]);

      const foreign = await post(neighbor, { body: 'hola', audience: comuna, matchId });
      const missing = await post(neighbor, { body: 'hola', audience: comuna, matchId: 'cnoexiste' });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(await prisma.post.count()).toBe(0);
    });

    it('"Adjuntar partido" de siempre: propuesto, próximo, sin cerrar, esperando al rival y cancelado se adjuntan siendo miembro (jugador incluido); `result` null', async () => {
      const pending = await finishedMatch();
      const waiting = await finishedMatch();
      await put(world.proposer, waiting, { home: 1, away: 0 });
      const proposed = await insertMatch(world, { status: 'propuesto' });
      const upcoming = await insertMatch(world, { status: 'confirmado' });
      const cancelled = await insertMatch(world, { status: 'cancelado' });

      for (const matchId of [pending, waiting, proposed, upcoming, cancelled]) {
        const res = await post(proposerPlayer, { body: '¡Se viene!', audience: comuna, matchId });
        expect({ matchId, status: res.status }).toEqual({ matchId, status: 201 });
        const match = await prisma.match.findUniqueOrThrow({ where: { id: matchId } });
        expect(res.body.data.match).toEqual({
          id: matchId,
          home: { teamId: world.proposerTeamId, name: 'A' },
          away: { teamId: world.rivalTeamId, name: 'B' },
          result: null,
          playedAt: match.startAt.toISOString(),
          venueName: 'Cancha Int',
          status: match.status,
          startAt: match.startAt.toISOString(),
          endAt: match.endAt.toISOString(),
          venue: { id: world.venueId, name: 'Cancha Int' },
          teams: { proponente: { id: world.proposerTeamId, name: 'A' }, rival: { id: world.rivalTeamId, name: 'B' } },
        });
        // El texto solo es opcional en una publicación de resultado.
        const blank = await post(world.proposer, { body: '  ', audience: comuna, matchId });
        expect(blank.status).toBe(400);
        expect(blank.body.errors).toEqual([{ field: 'body', message: expect.any(String) }]);
      }
      expect(await prisma.post.count()).toBe(5);
    });

    it('en disputa y cerrado como "no se jugó" → 422 MATCH_NOT_PLAYED; nada creado', async () => {
      const disputed = await finishedMatch();
      await put(world.proposer, disputed, { home: 1, away: 0 });
      await put(world.rivalCaptain, disputed, { home: 0, away: 1 });
      const notPlayed = await finishedMatch();
      await put(world.proposer, notPlayed, { notPlayed: true });
      expect((await put(world.rivalCaptain, notPlayed, { notPlayed: true })).body.data.closure.status).toBe('NOT_PLAYED');

      for (const matchId of [disputed, notPlayed]) {
        for (const user of [world.proposer, proposerPlayer]) {
          const res = await post(user, { body: 'resultado', audience: comuna, matchId });
          expect({ matchId, status: res.status }).toEqual({ matchId, status: 422 });
          expect(res.body.errors).toEqual([{ field: 'matchId', code: 'MATCH_NOT_PLAYED', message: res.body.message }]);
        }
      }
      expect(await prisma.post.count()).toBe(0);
    });

    it('capitán destituido después de jugar → 403; el capitán nuevo sí publica', async () => {
      const matchId = await finishedMatch({ home: 2, away: 2 });
      await prisma.teamMember.update({
        where: { teamId_userId: { teamId: world.proposerTeamId, userId: world.proposer.id } },
        data: { role: 'jugador' },
      });
      await prisma.teamMember.update({
        where: { teamId_userId: { teamId: world.proposerTeamId, userId: proposerPlayer.id } },
        data: { role: 'capitan' },
      });
      expect((await post(world.proposer, { audience: comuna, matchId })).status).toBe(403);
      expect((await post(proposerPlayer, { audience: comuna, matchId })).status).toBe(201);
    });

    it('las reglas de audiencia del muro siguen valiendo con partido (403 NOT_IN_AUDIENCE) y el texto pasa el filtro', async () => {
      const matchId = await finishedMatch({ home: 1, away: 0 });
      const otherComuna = await post(world.proposer, { audience: { type: 'comuna', id: 'maipu' }, matchId });
      expect(otherComuna.status).toBe(403);
      expect(otherComuna.body.errors[0].code).toBe('NOT_IN_AUDIENCE');
      const offensive = await post(world.proposer, { body: 'aweonao', audience: comuna, matchId });
      expect(offensive.status).toBe(422);
      expect(offensive.body.errors[0].code).toBe('OFFENSIVE_CONTENT');
      const team = await post(world.proposer, { audience: { type: 'team', id: world.proposerTeamId }, matchId });
      expect(team.status).toBe(201);
      expect(team.body.data.audience).toEqual({ type: 'team', team: { id: world.proposerTeamId, name: 'A' } });
      expect(await prisma.post.count()).toBe(1);
    });

    it('CHECK: sin texto solo con partido adjunto (la app lo limita a partidos jugados)', async () => {
      await expect(
        prisma.post.create({ data: { authorId: world.proposer.id, body: '  ', audienceType: 'comuna', comunaId: 'nunoa' } }),
      ).rejects.toThrow(/posts_body_not_blank_unless_match/);
    });
  });

  describe('migración 20261116230000_posts_match_result', () => {
    it('CHECK posts_body_not_blank_unless_match reemplaza al anterior; índice posts_matchId_idx; FK SET NULL intacta', async () => {
      const checks = await prisma.$queryRaw<{ conname: string; def: string }[]>`
        SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = '"posts"'::regclass AND contype IN ('c', 'f') ORDER BY conname`;
      const names = checks.map((c) => c.conname);
      expect(names).toContain('posts_body_not_blank_unless_match');
      expect(names).not.toContain('posts_body_not_blank');
      expect(checks.find((c) => c.conname === 'posts_matchId_fkey')?.def).toMatch(/ON DELETE SET NULL/);
      const indexes = await prisma.$queryRaw<{ indexdef: string }[]>`
        SELECT indexdef FROM pg_indexes WHERE tablename = 'posts' AND indexname = 'posts_matchId_idx'`;
      expect(indexes).toHaveLength(1);
      expect(indexes[0].indexdef).toMatch(/\("matchId"\)/);
    });
  });

  describe('GET /api/matches: `closure` en cada ítem', () => {
    it('mismo `closure` que el detalle, relativo a quien consulta; pendingResult conserva su semántica', async () => {
      const pending = await finishedMatch();
      const waiting = await finishedMatch();
      await put(world.proposer, waiting, { home: 2, away: 1 });
      const disputed = await finishedMatch();
      await put(world.proposer, disputed, { home: 2, away: 1 });
      await put(world.rivalCaptain, disputed, { home: 0, away: 0 });
      const played = await finishedMatch({ home: 4, away: 0 });
      const upcoming = await insertMatch(world, { status: 'confirmado' });

      for (const user of [world.proposer, world.rivalCaptain, proposerPlayer]) {
        const list = await request(app).get('/api/matches?limit=50').set('Authorization', bearerFor(user));
        expect(list.status).toBe(200);
        const items = list.body.data.matches as { id: string; closure: unknown }[];
        expect(items.map((m) => m.id).sort()).toEqual([pending, waiting, disputed, played, upcoming].sort());
        for (const item of items) {
          const one = await request(app).get(`/api/matches/${item.id}`).set('Authorization', bearerFor(user));
          expect({ id: item.id, closure: item.closure }).toEqual({ id: item.id, closure: one.body.data.closure });
        }
      }

      const mine = await request(app).get('/api/matches?pendingResult=true').set('Authorization', bearerFor(world.proposer));
      const byId = new Map((mine.body.data.matches as { id: string; closure: { status: string } }[]).map((m) => [m.id, m.closure]));
      expect([...byId.keys()].sort()).toEqual([pending, waiting, disputed].sort());
      expect(byId.get(pending)).toEqual({ status: 'PENDING', myReport: null, rivalReport: null, result: null });
      expect(byId.get(waiting)).toEqual({
        status: 'WAITING_RIVAL',
        myReport: { home: 2, away: 1, notPlayed: false },
        rivalReport: null,
        result: null,
      });
      expect(byId.get(disputed)).toMatchObject({ status: 'DISPUTED' });

      const rival = await request(app).get('/api/matches?pendingResult=true').set('Authorization', bearerFor(world.rivalCaptain));
      const rivalById = new Map((rival.body.data.matches as { id: string; closure: { status: string } }[]).map((m) => [m.id, m.closure]));
      expect(rivalById.get(waiting)?.status).toBe('WAITING_ME');
    });
  });
});
