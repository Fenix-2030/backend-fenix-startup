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

describe('SCRUM-96: email de los miembros solo para el capitán', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player1: TestUser;
  let player2: TestUser;
  let outsider: TestUser;
  const TEAM_ID = 'team-96';

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan96@fenix.app', 'Capitán Fénix');
    player1 = await seedUser('jugador96a@fenix.app', 'Jugador Uno');
    player2 = await seedUser('jugador96b@fenix.app', 'Jugador Dos');
    outsider = await seedUser('ajeno96@fenix.app', 'Usuario Ajeno');
    __seedTeam({ id: TEAM_ID, name: 'Los Pumas', sport: 'futbol' });
    __seedTeamMember({ teamId: TEAM_ID, userId: captain.id, role: 'capitan' });
    __seedTeamMember({ teamId: TEAM_ID, userId: player1.id, role: 'jugador' });
    __seedTeamMember({ teamId: TEAM_ID, userId: player2.id, role: 'jugador' });
  });

  const allEmails = (): string[] => [captain.email, player1.email, player2.email];

  function getDetail(viewer: TestUser): request.Test {
    return request(app).get(`/api/teams/${TEAM_ID}`).set('Authorization', bearer(viewer));
  }

  it('AC-1: un jugador recibe 200 sin ningún email (ni el propio) y sin la clave `email`', async () => {
    const res = await getDetail(player1);

    expect(res.status).toBe(200);
    for (const email of allEmails()) {
      expect(res.text).not.toContain(email);
    }
    const members = res.body.data.members as { user: Record<string, unknown> }[];
    expect(members).toHaveLength(3);
    for (const member of members) {
      expect(member.user).not.toHaveProperty('email');
      expect(Object.keys(member.user).sort()).toEqual(['id', 'name']);
    }
  });

  it('AC-2: el capitán ve el email de cada miembro', async () => {
    const res = await getDetail(captain);

    expect(res.status).toBe(200);
    const members = res.body.data.members as { userId: string; user: { email?: string } }[];
    expect(members.map((m) => m.user.email).sort()).toEqual([...allEmails()].sort());
  });

  it('AC-3: PATCH promover (capitán) → 200 con email; jugador en POST/PATCH de miembros → 403 sin email', async () => {
    const asPlayerPost = await request(app)
      .post(`/api/teams/${TEAM_ID}/members`)
      .set('Authorization', bearer(player1))
      .send({ email: outsider.email });
    expect(asPlayerPost.status).toBe(403);
    expect(asPlayerPost.text).not.toContain('@fenix.app');

    const asPlayerPatch = await request(app)
      .patch(`/api/teams/${TEAM_ID}/members/${player2.id}`)
      .set('Authorization', bearer(player1))
      .send({ role: 'capitan' });
    expect(asPlayerPatch.status).toBe(403);
    expect(asPlayerPatch.text).not.toContain('@fenix.app');

    const promote = await request(app)
      .patch(`/api/teams/${TEAM_ID}/members/${player1.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });
    expect(promote.status).toBe(200);
    const members = promote.body.data.members as { user: { email?: string } }[];
    expect(members.map((m) => m.user.email).sort()).toEqual([...allEmails()].sort());
  });

  it('AC-3: POST agregar miembro (capitán) → 201 con user.email', async () => {
    const res = await request(app)
      .post(`/api/teams/${TEAM_ID}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: outsider.email });

    expect(res.status).toBe(201);
    expect(res.body.data.user).toEqual({ id: outsider.id, email: outsider.email, name: outsider.nombre });
  });

  it('AC-4: tras transferir la capitanía, el ex-capitán ya no ve emails y el nuevo capitán sí', async () => {
    const promote = await request(app)
      .patch(`/api/teams/${TEAM_ID}/members/${player1.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });
    expect(promote.status).toBe(200);

    const asFormerCaptain = await getDetail(captain);
    expect(asFormerCaptain.status).toBe(200);
    for (const email of allEmails()) {
      expect(asFormerCaptain.text).not.toContain(email);
    }

    const asNewCaptain = await getDetail(player1);
    expect(asNewCaptain.status).toBe(200);
    const members = asNewCaptain.body.data.members as { user: { email?: string } }[];
    expect(members.map((m) => m.user.email).sort()).toEqual([...allEmails()].sort());
  });

  it('AC-5: no miembro → 404 plano sin emails; sin sesión → 401', async () => {
    const asOutsider = await getDetail(outsider);
    expect(asOutsider.status).toBe(404);
    expect(asOutsider.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });

    const anonymous = await request(app).get(`/api/teams/${TEAM_ID}`);
    expect(anonymous.status).toBe(401);
    expect(anonymous.text).not.toContain('@fenix.app');
  });
});
