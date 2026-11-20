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
import { clock } from '../../src/utils/clock';

interface Summary {
  id: string;
  viewer: { canAccept: boolean; canReject: boolean; myTeamSide: string | null };
}

/**
 * AC-16/AC-17/AC-18 contra SQL REAL: el filtro por relaciones (teams.some →
 * side/team.members.some) lo resuelve Postgres, no la app.
 */
describeIntegration('Listado y bandeja contra Postgres real (SCRUM-39, AC-16..AC-18)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  let inbox: { early: string; late: string; confirmed: string; toC: string; foreign: string };

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
    const teamC = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
    const late = await insertMatch(world, { startAt: new Date('2030-03-01T18:00:00.000Z') });
    const early = await insertMatch(world, { startAt: new Date('2030-02-01T18:00:00.000Z') });
    const confirmed = await insertMatch(world, { status: 'confirmado', startAt: new Date('2030-01-20T18:00:00.000Z') });
    const toC = await insertMatch(world, { rivalTeamId: teamC.id, startAt: new Date('2030-01-10T18:00:00.000Z') });
    // Partido totalmente ajeno (owner y equipos sin relación con U/R/J).
    const teamD = await prisma.team.create({ data: { name: 'D', sport: 'futbol' } });
    const foreignMatch = await prisma.match.create({
      data: {
        sport: 'futbol',
        venueId: world.venueId,
        startAt: new Date('2030-01-01T18:00:00.000Z'),
        endAt: new Date('2030-01-01T19:00:00.000Z'),
        ownerId: world.outsider.id,
      },
    });
    await prisma.matchTeam.createMany({
      data: [
        { matchId: foreignMatch.id, teamId: teamC.id, side: 'proponente' },
        { matchId: foreignMatch.id, teamId: teamD.id, side: 'rival' },
      ],
    });
    inbox = { early, late, confirmed, toC, foreign: foreignMatch.id };
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function list(user: IntUser, qs = ''): request.Test {
    return request(app).get(`/api/matches${qs}`).set('Authorization', bearerFor(user));
  }

  function ids(res: request.Response): string[] {
    return (res.body.data.matches as Summary[]).map((m) => m.id);
  }

  it('AC-16: received&status=propuesto → los 2 de B asc, total=2; R canAccept=true, J canAccept=false', async () => {
    const asR = await list(world.rivalCaptain, '?scope=received&status=propuesto');
    const asJ = await list(world.rivalPlayer, '?scope=received&status=propuesto');

    for (const res of [asR, asJ]) {
      expect(res.status).toBe(200);
      expect(ids(res)).toEqual([inbox.early, inbox.late]);
      expect(res.body.data.total).toBe(2);
    }
    expect((asR.body.data.matches as Summary[]).map((m) => m.viewer.canAccept)).toEqual([true, true]);
    expect((asJ.body.data.matches as Summary[]).map((m) => m.viewer.canAccept)).toEqual([false, false]);
    expect((asJ.body.data.matches as Summary[])[0].viewer.myTeamSide).toBe('rival');
  });

  it('AC-17: limit=1&offset=1 → el segundo, total correcto', async () => {
    const res = await list(world.rivalCaptain, '?scope=received&status=propuesto&limit=1&offset=1');

    expect(ids(res)).toEqual([inbox.late]);
    expect(res.body.data).toMatchObject({ total: 2, limit: 1, offset: 1 });
  });

  it('AC-18: all → owner o miembro, sin ajenos; sent → solo ownerId=U', async () => {
    const all = await list(world.proposer);
    const sent = await list(world.proposer, '?scope=sent');
    const allR = await list(world.rivalCaptain);
    const outsiderSent = await list(world.outsider, '?scope=sent');

    const mine = [inbox.toC, inbox.confirmed, inbox.early, inbox.late];
    expect(ids(all)).toEqual(mine);
    expect(all.body.data.total).toBe(4);
    expect(ids(sent)).toEqual(mine);
    expect(ids(allR)).toEqual([inbox.confirmed, inbox.early, inbox.late]);
    expect(ids(outsiderSent)).toEqual([inbox.foreign]);
  });

  it('AC-01 end-to-end: POST persiste side proponente/rival en Postgres', async () => {
    // SCRUM-93: startAt ≤ now + 365 d al proponer; la fecha fija de 2031 requiere un reloj fijo.
    jest.spyOn(clock, 'now').mockReturnValue(new Date('2030-06-01T12:00:00.000Z'));
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearerFor(world.proposer))
      .send({
        sport: 'futbol',
        venueId: world.venueId,
        startAt: '2031-01-01T18:00:00.000Z',
        endAt: '2031-01-01T19:00:00.000Z',
        proposerTeamId: world.proposerTeamId,
        rivalTeamId: world.rivalTeamId,
      });

    expect(res.status).toBe(201);
    const links = await prisma.matchTeam.findMany({
      where: { matchId: res.body.data.id },
      orderBy: { side: 'asc' },
      select: { teamId: true, side: true },
    });
    expect(links).toEqual([
      { teamId: world.proposerTeamId, side: 'proponente' },
      { teamId: world.rivalTeamId, side: 'rival' },
    ]);
  });
});
