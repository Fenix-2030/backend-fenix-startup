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
import { __resetMockPrisma, __seedTeamMember } from '../../helpers/prismaMock';

describe('GET /api/matches/:matchId (SCRUM-17, AC-04)', () => {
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

  it('AC-04: el owner obtiene 200 con MatchDetail completo', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const match = res.body.data;
    expect(match.id).toBe(created.id);
    expect(match.sport).toBe('futbol');
    expect(match.status).toBe('propuesto');
    expect(match.owner).toEqual({ id: owner.id, email: owner.email, name: owner.nombre });
    expect(match.venue.id).toBe(scenario.venueId);
    expect(match.teams).toHaveLength(1);
  });

  it('AC-04: un miembro de un equipo participante (no owner) obtiene 200', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(member));

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(created.id);
  });

  it('AC-04: un NO participante recibe 404 plano (sin leak de existencia)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(foreign));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Partido no encontrado' });
  });

  it('AC-04: partido inexistente responde 404', async () => {
    const res = await request(app)
      .get('/api/matches/match-inexistente')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Partido no encontrado' });
  });

  it('AC-04: id malformado responde 400 (sin consultar BD)', async () => {
    const res = await request(app)
      .get('/api/matches/id%20con%20espacios%20y%20s%C3%ADmbolos!')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'error', message: 'El id del partido es inválido' });
  });
});
