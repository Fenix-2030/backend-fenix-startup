import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';

interface Summary {
  id: string;
  startAt: string;
}

const HOUR = 3600_000;
const FROM = new Date('2030-06-01T18:00:00.000Z');

/**
 * SCRUM-175 contra SQL REAL: `from` filtra `startAt >= from` en el where (página y
 * count), combinado con scope/status/limit/offset; el acceso no cambia.
 */
describeIntegration('GET /api/matches?from contra Postgres real (SCRUM-175)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  let future: { first: string; second: string; confirmed: string; toRival: string };
  let foreign: string;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
    // 60 partidos pasados (1 h c/u, bien antes de FROM) del proponente.
    for (let i = 0; i < 60; i++) {
      await insertMatch(world, { startAt: new Date(FROM.getTime() - (i + 2) * 24 * HOUR) });
    }
    // Futuros: uno exactamente en FROM (borde), otro después, un confirmado y uno antes por 1 s.
    const second = await insertMatch(world, { startAt: new Date(FROM.getTime() + 2 * 24 * HOUR) });
    const first = await insertMatch(world, { startAt: FROM });
    const confirmed = await insertMatch(world, { status: 'confirmado', startAt: new Date(FROM.getTime() + 5 * 24 * HOUR) });
    await insertMatch(world, { startAt: new Date(FROM.getTime() - 1000) });
    future = { first, second, confirmed, toRival: first };
    // Partido ajeno futuro: nadie de U/R/J participa.
    const teamC = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
    const teamD = await prisma.team.create({ data: { name: 'D', sport: 'futbol' } });
    const m = await prisma.match.create({
      data: {
        sport: 'futbol',
        venueId: world.venueId,
        startAt: new Date(FROM.getTime() + 24 * HOUR),
        endAt: new Date(FROM.getTime() + 25 * HOUR),
        ownerId: world.outsider.id,
      },
    });
    await prisma.matchTeam.createMany({
      data: [
        { matchId: m.id, teamId: teamC.id, side: 'proponente' },
        { matchId: m.id, teamId: teamD.id, side: 'rival' },
      ],
    });
    foreign = m.id;
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function list(user: IntUser, qs = ''): request.Test {
    return request(app).get(`/api/matches${qs}`).set('Authorization', bearerFor(user));
  }

  const ids = (res: request.Response): string[] => (res.body.data.matches as Summary[]).map((m) => m.id);

  it('AC-1: 60 pasados + 3 futuros (+1 a 1 s antes) → scope=all&from&limit=50 devuelve solo los futuros asc', async () => {
    const res = await list(world.proposer, `?scope=all&from=${FROM.toISOString().replace('.000Z', 'Z')}&limit=50`);

    expect(res.status).toBe(200);
    expect(ids(res)).toEqual([future.first, future.second, future.confirmed]);
    expect(res.body.data).toMatchObject({ total: 3, limit: 50, offset: 0 });
    expect(ids(res)).not.toContain(foreign);
  });

  it('sin from, la página sigue siendo la de siempre (los 50 más antiguos de 64) y total=64', async () => {
    const res = await list(world.proposer, '?scope=all&limit=50');

    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(64);
    expect(res.body.data.matches).toHaveLength(50);
    expect(ids(res)).not.toContain(future.first);
  });

  it('AC-2: from == startAt incluye el partido (>=); 1 s después lo excluye; con offset offset=1', async () => {
    const at = await list(world.proposer, '?from=2030-06-01T18:00:00Z');
    const after = await list(world.proposer, '?from=2030-06-01T18:00:01Z');
    const paged = await list(world.proposer, '?from=2030-06-01T18:00:00Z&limit=1&offset=1');

    expect(ids(at)).toEqual([future.first, future.second, future.confirmed]);
    expect(ids(after)).toEqual([future.second, future.confirmed]);
    expect(after.body.data.total).toBe(2);
    expect(ids(paged)).toEqual([future.second]);
    expect(paged.body.data).toMatchObject({ total: 3, limit: 1, offset: 1 });
  });

  it('acepta offset numérico equivalente (-03:00) y fechas pasadas', async () => {
    const tz = await list(world.proposer, `?from=${encodeURIComponent('2030-06-01T15:00:00-03:00')}`);
    const past = await list(world.proposer, '?from=2000-01-01T00:00:00Z&limit=1');

    expect(ids(tz)).toEqual([future.first, future.second, future.confirmed]);
    expect(past.body.data.total).toBe(64);
  });

  it('AC-3: combinado con status respeta ambos y total cuenta solo los filtrados', async () => {
    const res = await list(world.proposer, '?from=2030-06-01T18:00:00Z&status=confirmado');
    const none = await list(world.proposer, '?from=2030-06-01T18:00:00Z&status=cancelado');

    expect(ids(res)).toEqual([future.confirmed]);
    expect(res.body.data.total).toBe(1);
    expect(ids(none)).toEqual([]);
    expect(none.body.data.total).toBe(0);
  });

  it('AC-3: combinado con scope sent/received/all y sin ver partidos ajenos', async () => {
    const q = '&from=2030-06-01T18:00:00Z';
    const sent = await list(world.proposer, `?scope=sent${q}`);
    const receivedByProposer = await list(world.proposer, `?scope=received${q}`);
    const asRival = await list(world.rivalCaptain, `?scope=received${q}`);
    const asRivalPlayer = await list(world.rivalPlayer, `?scope=all${q}`);
    const asRivalSent = await list(world.rivalCaptain, `?scope=sent${q}`);
    const asOutsider = await list(world.outsider, `?scope=all${q}`);

    expect(ids(sent)).toEqual([future.first, future.second, future.confirmed]);
    expect(receivedByProposer.body.data.total).toBe(0);
    expect(ids(asRival)).toEqual([future.first, future.second, future.confirmed]);
    expect(ids(asRivalPlayer)).toEqual([future.first, future.second, future.confirmed]);
    expect(asRivalSent.body.data.total).toBe(0);
    // El ajeno (owner del partido de foreign) solo ve el suyo, no los de U/R.
    expect(ids(asOutsider)).toEqual([foreign]);
  });

  it.each([
    '?from=2026-02-30T10:00:00Z',
    '?from=ayer',
    '?from=2030-06-01T18:00Z',
    '?from=a&from=b',
    '?from[x]=1',
  ])('AC-4: %s → 400 con errors[field=from]', async (qs) => {
    const res = await list(world.proposer, qs);

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect((res.body.errors as { field: string }[]).map((e) => e.field)).toEqual(['from']);
  });

  it('acceso denegado intacto: sin sesión → 401', async () => {
    const res = await request(app).get('/api/matches?from=2030-06-01T18:00:00Z');

    expect(res.status).toBe(401);
  });
});
