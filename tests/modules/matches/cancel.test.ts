import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  seedMatchScenario,
  seedUser,
  validMatchBody,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __seedMatch,
  __seedTeamMember,
  __storedMatchById,
  __storedMatches,
} from '../../helpers/prismaMock';

describe('DELETE /api/matches/:matchId — cancelación (SCRUM-17, AC-07)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let member: TestUser;
  let foreign: TestUser;
  let scenario: { venueId: string; teamId: string };

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Owner Partido');
    member = await seedUser('member@fenix.app', 'Miembro Equipo');
    foreign = await seedUser('foreign@fenix.app', 'Ajeno Total');
    scenario = seedMatchScenario(owner);
    __seedTeamMember({ teamId: scenario.teamId, userId: member.id, role: 'jugador' });
  });

  it('AC-07: DELETE sobre propuesto → 204 y GET posterior muestra status cancelado (soft, la fila se conserva)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const del = await request(app)
      .delete(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner));

    expect(del.status).toBe(204);
    expect(del.body).toEqual({});

    // Soft-delete: la fila SIGUE en BD (prohibido hard-delete).
    expect(__storedMatches()).toHaveLength(1);
    expect(__storedMatchById(created.id as string)?.status).toBe('cancelado');

    const get = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner));
    expect(get.status).toBe(200);
    expect(get.body.data.status).toBe('cancelado');
  });

  it('AC-07: DELETE sobre confirmado → 204 (transición confirmado→cancelado)', async () => {
    const match = __seedMatch({ venueId: scenario.venueId, ownerId: owner.id, status: 'confirmado' });

    const res = await request(app)
      .delete(`/api/matches/${match.id}`)
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(204);
    expect(__storedMatchById(match.id)?.status).toBe('cancelado');
  });

  it('AC-07: repetir el DELETE es idempotente (204 de nuevo, sin corromper estado)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const first = await request(app)
      .delete(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner));
    const second = await request(app)
      .delete(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner));

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(__storedMatchById(created.id as string)?.status).toBe('cancelado');
  });

  it('AC-07: un no-owner (participante) recibe 403', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .delete(`/api/matches/${created.id}`)
      .set('Authorization', bearer(member));

    expect(res.status).toBe(403);
    expect(__storedMatchById(created.id as string)?.status).toBe('propuesto');
  });

  it('AC-07: un NO participante recibe 404 (sin leak)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .delete(`/api/matches/${created.id}`)
      .set('Authorization', bearer(foreign));

    expect(res.status).toBe(404);
  });

  it('AC-07: partido inexistente responde 404', async () => {
    const res = await request(app)
      .delete('/api/matches/match-inexistente')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(404);
  });

  it('AC-07: id malformado responde 400', async () => {
    const res = await request(app)
      .delete('/api/matches/id%20con%20espacios%20y%20s%C3%ADmbolos!')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'error', message: 'El id del partido es inválido' });
  });
});
