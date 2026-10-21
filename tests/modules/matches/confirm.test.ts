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
} from '../../helpers/prismaMock';

describe('PATCH /api/matches/:matchId — confirmación (SCRUM-17, AC-06)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let member: TestUser;
  let scenario: { venueId: string; teamId: string };

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Owner Partido');
    member = await seedUser('member@fenix.app', 'Miembro Equipo');
    scenario = seedMatchScenario(owner);
    __seedTeamMember({ teamId: scenario.teamId, userId: member.id, role: 'jugador' });
  });

  it('AC-06: propuesto + status "confirmado" → 200 con status confirmado (transición propuesto→confirmado)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ status: 'confirmado' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.status).toBe('confirmado');
    expect(__storedMatchById(created.id as string)?.status).toBe('confirmado');
  });

  it.each([
    { desc: 'status "propuesto"', status: 'propuesto' },
    { desc: 'status "cancelado"', status: 'cancelado' },
    { desc: 'status fuera del enum ("jugado")', status: 'jugado' },
    { desc: 'status en mayúsculas', status: 'CONFIRMADO' },
  ])('AC-06: $desc responde 400 con errors[] (field status) y NO cambia el estado', async ({ status }) => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ status });

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'status' })]),
    );
    expect(__storedMatchById(created.id as string)?.status).toBe('propuesto');
  });

  it('AC-06: confirmar un partido ya confirmado responde 409', async () => {
    const match = __seedMatch({ venueId: scenario.venueId, ownerId: owner.id, status: 'confirmado' });

    const res = await request(app)
      .patch(`/api/matches/${match.id}`)
      .set('Authorization', bearer(owner))
      .send({ status: 'confirmado' });

    expect(res.status).toBe(409);
  });

  it('AC-06: confirmar un partido cancelado responde 409 (cancelado es terminal)', async () => {
    const match = __seedMatch({ venueId: scenario.venueId, ownerId: owner.id, status: 'cancelado' });

    const res = await request(app)
      .patch(`/api/matches/${match.id}`)
      .set('Authorization', bearer(owner))
      .send({ status: 'confirmado' });

    expect(res.status).toBe(409);
  });

  it('AC-06: un no-owner no puede confirmar (403)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(member))
      .send({ status: 'confirmado' });

    expect(res.status).toBe(403);
    expect(__storedMatchById(created.id as string)?.status).toBe('propuesto');
  });

  it('AC-06: confirmación + edición de campos en el mismo PATCH (desde propuesto) → 200 con ambos aplicados', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ status: 'confirmado', startAt: '2030-01-15T18:30:00.000Z' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('confirmado');
    expect(res.body.data.startAt).toBe('2030-01-15T18:30:00.000Z');
  });
});
