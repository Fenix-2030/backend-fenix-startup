import request from 'supertest';
import {
  bearer,
  createTeamViaApi,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import { __resetMockPrisma, __storedTeamById, __storedTeamMembers } from '../../helpers/prismaMock';

describe('DELETE /api/teams/:teamId — archivado (SCRUM-15, AC-06)', () => {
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
    await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });
  });

  it('AC-06: el capitán archiva → 204, la fila y las membresías SE CONSERVAN (soft-delete)', async () => {
    const res = await request(app)
      .delete(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain));

    expect(res.status).toBe(204);
    expect(res.text).toBe('');

    // La fila sigue en BD con archived=true (prohibido hard-delete).
    expect(__storedTeamById(teamId)).toBeDefined();
    expect(__storedTeamById(teamId)?.archived).toBe(true);
    expect(__storedTeamMembers().filter((m) => m.teamId === teamId)).toHaveLength(2);
  });

  it('AC-06: tras archivar, GET /teams no lo incluye y GET /teams/:id devuelve archived=true', async () => {
    await request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearer(captain));

    const list = await request(app).get('/api/teams').set('Authorization', bearer(captain));
    expect(list.status).toBe(200);
    expect(list.body.data.teams).toHaveLength(0);

    const detail = await request(app)
      .get(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain));
    expect(detail.status).toBe(200);
    expect(detail.body.data.archived).toBe(true);
  });

  it('AC-06: un jugador (miembro no capitán) recibe 403 y el equipo NO se archiva', async () => {
    const res = await request(app)
      .delete(`/api/teams/${teamId}`)
      .set('Authorization', bearer(player));

    expect(res.status).toBe(403);
    expect(__storedTeamById(teamId)?.archived).toBe(false);
  });

  it('AC-06: un no-miembro recibe 404', async () => {
    const res = await request(app)
      .delete(`/api/teams/${teamId}`)
      .set('Authorization', bearer(outsider));

    expect(res.status).toBe(404);
  });

  it('mutaciones sobre equipo archivado responden 404 (soft-delete efectivo, documentado en PR)', async () => {
    await request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearer(captain));

    const patch = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain))
      .send({ name: 'Reabierto' });
    expect(patch.status).toBe(404);

    const addMember = await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: outsider.email });
    expect(addMember.status).toBe(404);

    const doubleDelete = await request(app)
      .delete(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain));
    expect(doubleDelete.status).toBe(404);
  });
});
