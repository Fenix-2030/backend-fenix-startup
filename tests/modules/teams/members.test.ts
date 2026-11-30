import request from 'supertest';
import {
  bearer,
  createTeamViaApi,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import { __resetMockPrisma, __seedTeamMember, __storedTeamMembers } from '../../helpers/prismaMock';
import { CAPTAIN_SELF_MESSAGE } from '../../../src/modules/teams/service';
import { TEAM_MAX_MEMBERS } from '../../../src/modules/teams/membershipPolicy';

describe('POST /api/teams/:teamId/members (SCRUM-15, AC-07)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;
  let teamId: string;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
    outsider = await seedUser('ajeno@fenix.app', 'Usuario Ajeno');
    const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
    teamId = team.id as string;
  });

  it('AC-07: el capitán agrega un usuario registrado → 201 MemberView con role=jugador y memberCount+1', async () => {
    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('success');
    expect(res.body.data).toEqual({
      userId: player.id,
      role: 'jugador',
      joinedAt: expect.any(String),
      user: { id: player.id, email: player.email, name: player.nombre },
    });

    const list = await request(app).get('/api/teams').set('Authorization', bearer(captain));
    expect(list.body.data.teams[0].memberCount).toBe(2);

    const detail = await request(app)
      .get(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain));
    expect(detail.body.data.members).toHaveLength(2);
  });

  it('el capitán puede llenar el último cupo, contando su propia membresía', async () => {
    for (let i = 0; i < TEAM_MAX_MEMBERS - 2; i += 1) {
      __seedTeamMember({ teamId, userId: `existing-${i}` });
    }

    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });

    expect(res.status).toBe(201);
    expect(__storedTeamMembers().filter((member) => member.teamId === teamId)).toHaveLength(TEAM_MAX_MEMBERS);
  });

  it('rechaza altas manuales al llegar al límite sin quitar miembros existentes', async () => {
    for (let i = 0; i < TEAM_MAX_MEMBERS - 1; i += 1) {
      __seedTeamMember({ teamId, userId: `existing-${i}` });
    }

    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: outsider.email });

    expect(res.status).toBe(409);
    expect(res.body.message).toBe('El equipo ya completó sus cupos');
    expect(res.body.errors[0]).toMatchObject({ field: 'teamId', code: 'TEAM_FULL' });
    expect(__storedTeamMembers().filter((member) => member.teamId === teamId)).toHaveLength(TEAM_MAX_MEMBERS);
  });

  it('AC-07: email ya miembro → 409', async () => {
    await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });

    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      status: 'error',
      message: 'El usuario ya es miembro del equipo',
    });
  });

  it('AC-07: email no registrado → 404 (no se crea membresía)', async () => {
    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: 'nadie@fenix.app' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      status: 'error',
      message: 'No existe un usuario registrado con ese email',
    });
  });

  it.each([
    { desc: 'email vacío', email: '' },
    { desc: 'email sin arroba', email: 'sin-arroba' },
    { desc: 'email no string', email: 42 },
  ])('AC-07: 400 — $desc', async ({ email }) => {
    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email });

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
  });

  it('AC-07: un jugador (miembro no capitán) recibe 403', async () => {
    await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });

    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(player))
      .send({ email: outsider.email });

    expect(res.status).toBe(403);
  });

  it('AC-07: un no-miembro recibe 404', async () => {
    const res = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(outsider))
      .send({ email: player.email });

    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/teams/:teamId/members/:userId (SCRUM-15, AC-09)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let teamId: string;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
    const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
    teamId = team.id as string;
    await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });
  });

  it('AC-09: el capitán quita a un jugador → 204 y el detalle ya no lo lista', async () => {
    const res = await request(app)
      .delete(`/api/teams/${teamId}/members/${player.id}`)
      .set('Authorization', bearer(captain));

    expect(res.status).toBe(204);

    const detail = await request(app)
      .get(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain));
    expect(detail.body.data.members).toHaveLength(1);
    expect(detail.body.data.members[0].userId).toBe(captain.id);
  });

  it('AC-09: el capitán NO puede quitarse a sí mismo → 409', async () => {
    const res = await request(app)
      .delete(`/api/teams/${teamId}/members/${captain.id}`)
      .set('Authorization', bearer(captain));

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      status: 'error',
      message: CAPTAIN_SELF_MESSAGE,
    });
  });

  it('AC-09: quitar a quien no es miembro → 404', async () => {
    const outsider = await seedUser('ajeno@fenix.app', 'Usuario Ajeno');
    const res = await request(app)
      .delete(`/api/teams/${teamId}/members/${outsider.id}`)
      .set('Authorization', bearer(captain));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      status: 'error',
      message: 'El usuario no es miembro del equipo',
    });
  });

  it('AC-09: un jugador (miembro no capitán) recibe 403', async () => {
    const res = await request(app)
      .delete(`/api/teams/${teamId}/members/${captain.id}`)
      .set('Authorization', bearer(player));

    expect(res.status).toBe(403);
  });
});
