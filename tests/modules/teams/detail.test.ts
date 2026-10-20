import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __resetMockPrisma, __seedTeam, __seedTeamMember } from '../../helpers/prismaMock';

describe('GET /api/teams/:teamId (SCRUM-15, AC-04)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
    outsider = await seedUser('ajeno@fenix.app', 'Usuario Ajeno');
  });

  async function seedTeam(): Promise<void> {
    const team = __seedTeam({ id: 'team-1', name: 'Los Pumas', sport: 'futbol' });
    __seedTeamMember({ teamId: team.id, userId: captain.id, role: 'capitan' });
    __seedTeamMember({ teamId: team.id, userId: player.id, role: 'jugador' });
  }

  it('AC-04: miembro recibe el detalle con members completo (userId, role, joinedAt, user{id,email,name})', async () => {
    await seedTeam();

    const res = await request(app).get('/api/teams/team-1').set('Authorization', bearer(captain));

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const team = res.body.data;
    expect(team.id).toBe('team-1');
    expect(team.name).toBe('Los Pumas');
    expect(team.sport).toBe('futbol');
    expect(team.logoUrl).toBeNull();
    expect(team.archived).toBe(false);
    expect(team.createdAt).toEqual(expect.any(String));
    expect(team.updatedAt).toEqual(expect.any(String));
    expect(team.members).toHaveLength(2);
    const captainMember = team.members.find((m: { userId: string }) => m.userId === captain.id);
    expect(captainMember).toEqual({
      userId: captain.id,
      role: 'capitan',
      joinedAt: expect.any(String),
      user: { id: captain.id, email: captain.email, name: captain.nombre },
    });
    const playerMember = team.members.find((m: { userId: string }) => m.userId === player.id);
    expect(playerMember).toEqual({
      userId: player.id,
      role: 'jugador',
      joinedAt: expect.any(String),
      user: { id: player.id, email: player.email, name: player.nombre },
    });
  });

  it('AC-04: no-miembro recibe 404 plano (sin revelar existencia)', async () => {
    await seedTeam();

    const res = await request(app).get('/api/teams/team-1').set('Authorization', bearer(outsider));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
  });

  it('AC-04: id inexistente (formato válido) → 404', async () => {
    await seedTeam();

    const res = await request(app).get('/api/teams/no-existe').set('Authorization', bearer(captain));

    expect(res.status).toBe(404);
  });

  it.each(['!!malo!!', 'con espacios', 'a'.repeat(65)])(
    'AC-04: id malformado %j → 400',
    async (badId) => {
      const res = await request(app)
        .get(`/api/teams/${encodeURIComponent(badId)}`)
        .set('Authorization', bearer(captain));

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: 'El id del equipo es inválido',
      });
    },
  );
});
