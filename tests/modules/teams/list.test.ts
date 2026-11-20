import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import {
  __resetMockPrisma,
  __seedTeam,
  __seedTeamMember,
} from '../../helpers/prismaMock';

describe('GET /api/teams (SCRUM-15, AC-03)', () => {
  let app: ReturnType<typeof createTestApp>;
  let me: TestUser;
  let player: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    me = await seedUser('yo@fenix.app', 'Yo Capitán');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
  });

  async function seedFixture(): Promise<{ teamA: string; teamB: string }> {
    const teamA = __seedTeam({
      id: 'team-a',
      name: 'Equipo A',
      sport: 'futbol',
      archived: true,
      createdAt: new Date('2026-10-20T10:00:00.000Z'),
    });
    const teamB = __seedTeam({
      id: 'team-b',
      name: 'Equipo B',
      sport: 'basquetbol',
      createdAt: new Date('2026-10-20T11:00:00.000Z'),
    });
    __seedTeam({
      id: 'team-c',
      name: 'Equipo C',
      sport: 'otro',
      createdAt: new Date('2026-10-20T12:00:00.000Z'),
    });
    __seedTeamMember({ teamId: teamA.id, userId: me.id, role: 'capitan' });
    __seedTeamMember({ teamId: teamB.id, userId: me.id, role: 'capitan' });
    __seedTeamMember({ teamId: teamB.id, userId: player.id, role: 'jugador' });
    __seedTeamMember({ teamId: 'team-c', userId: player.id, role: 'capitan' });
    return { teamA: teamA.id, teamB: teamB.id };
  }

  it('AC-03: lista SOLO mis equipos con myRole y memberCount reales, createdAt desc', async () => {
    await seedFixture();

    const res = await request(app).get('/api/teams').set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.teams).toHaveLength(1);
    const team = res.body.data.teams[0];
    expect(team).toEqual({
      id: 'team-b',
      name: 'Equipo B',
      sport: 'basquetbol',
      format: null, // SCRUM-220
      logoUrl: null,
      memberCount: 2,
      myRole: 'capitan',
      createdAt: '2026-10-20T11:00:00.000Z',
      comunas: [], // SCRUM-45
    });
  });

  it('AC-03: el equipo archivado no aparece por defecto pero sí con ?includeArchived=true', async () => {
    await seedFixture();

    const withArchived = await request(app)
      .get('/api/teams?includeArchived=true')
      .set('Authorization', bearer(me));

    expect(withArchived.status).toBe(200);
    expect(withArchived.body.data.teams.map((t: { id: string }) => t.id)).toEqual([
      'team-b',
      'team-a',
    ]);

    const without = await request(app).get('/api/teams').set('Authorization', bearer(me));
    expect(without.body.data.teams.map((t: { id: string }) => t.id)).toEqual(['team-b']);
  });

  it('AC-03: myRole es el rol real del usuario en cada equipo', async () => {
    await seedFixture();

    const res = await request(app).get('/api/teams').set('Authorization', bearer(player));

    expect(res.status).toBe(200);
    const teams = res.body.data.teams as { id: string; myRole: string; memberCount: number }[];
    expect(teams).toHaveLength(2);
    const teamB = teams.find((t) => t.id === 'team-b');
    const teamC = teams.find((t) => t.id === 'team-c');
    expect(teamB?.myRole).toBe('jugador');
    expect(teamB?.memberCount).toBe(2);
    expect(teamC?.myRole).toBe('capitan');
    expect(teamC?.memberCount).toBe(1);
  });

  it('usuario sin equipos recibe teams: []', async () => {
    const loner = await seedUser('solo@fenix.app', 'Sin Equipos');
    const res = await request(app).get('/api/teams').set('Authorization', bearer(loner));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ teams: [] });
  });

  it('includeArchived con valor inválido se trata como false (leniente)', async () => {
    await seedFixture();

    const res = await request(app)
      .get('/api/teams?includeArchived=banana')
      .set('Authorization', bearer(me));

    expect(res.status).toBe(200);
    expect(res.body.data.teams.map((t: { id: string }) => t.id)).toEqual(['team-b']);
  });
});
