import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  FUTURE_END,
  seedMatchScenario,
  seedUser,
  validMatchBody,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __seedMatch,
  __seedTeam,
  __seedTeamMember,
  __storedMatchById,
  __storedMatchTeams,
} from '../../helpers/prismaMock';

describe('PATCH /api/matches/:matchId — edición (SCRUM-17, AC-05)', () => {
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

  it('AC-05: el owner edita startAt → 200, persiste y updatedAt avanza', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));
    const newStart = '2030-01-15T18:30:00.000Z'; // dentro del rango [startAt, endAt] guardado

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ startAt: newStart });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.startAt).toBe(newStart);
    expect(res.body.data.endAt).toBe(FUTURE_END);
    expect(res.body.data.status).toBe('propuesto');
    const stored = __storedMatchById(created.id as string);
    expect(stored).toBeDefined();
    expect(stored?.startAt.toISOString()).toBe(newStart);
    expect(stored?.updatedAt.getTime()).toBeGreaterThan(stored?.createdAt.getTime() ?? 0);
  });

  it('AC-05: un autenticado no-owner (pero participante) recibe 403', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(member))
      .send({ startAt: '2030-02-10T20:00:00.000Z' });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Solo el dueño del partido puede realizar esta acción',
    });
  });

  it('AC-05: un NO participante recibe 404 (sin leak)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(foreign))
      .send({ startAt: '2030-02-10T20:00:00.000Z' });

    expect(res.status).toBe(404);
  });

  it('AC-05: PATCH {} responde 400', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({});

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'body' })]),
    );
  });

  it('AC-05: PATCH sobre un partido confirmado responde 409', async () => {
    const match = __seedMatch({
      venueId: scenario.venueId,
      ownerId: owner.id,
      status: 'confirmado',
    });

    const res = await request(app)
      .patch(`/api/matches/${match.id}`)
      .set('Authorization', bearer(owner))
      .send({ startAt: '2030-02-10T20:00:00.000Z' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Solo los partidos propuestos se pueden editar',
    });
  });

  it('AC-05: PATCH sobre un partido cancelado responde 409', async () => {
    const match = __seedMatch({
      venueId: scenario.venueId,
      ownerId: owner.id,
      status: 'cancelado',
    });

    const res = await request(app)
      .patch(`/api/matches/${match.id}`)
      .set('Authorization', bearer(owner))
      .send({ sport: 'basquetbol' });

    expect(res.status).toBe(409);
  });

  it('AC-05: endAt igual o anterior al startAt guardado responde 400 (invariante mergeado)', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ endAt: '2030-01-15T18:00:00.000Z' }); // == startAt guardado

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'endAt' })]);
  });

  it('AC-05: mover startAt al pasado responde 400 y NO persiste', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ startAt: '2020-01-15T18:00:00.000Z' });

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'startAt' })]),
    );
    expect(__storedMatchById(created.id as string)?.startAt.toISOString()).toBe('2030-01-15T18:00:00.000Z');
  });

  it('AC-05: fecha no ISO responde 400 con errors[]', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ startAt: 'no-es-fecha' });

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'startAt' })]),
    );
  });

  it('AC-05: reemplazar teamIds persiste el nuevo conjunto de equipos', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));
    const secondTeam = __seedTeam({ name: 'Los Tigres', sport: 'futbol' });
    __seedTeamMember({ teamId: secondTeam.id, userId: owner.id });

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ teamIds: [secondTeam.id] });

    expect(res.status).toBe(200);
    expect(res.body.data.teams).toEqual([
      { id: secondTeam.id, name: 'Los Tigres', sport: 'futbol', logoUrl: null },
    ]);
    expect(__storedMatchTeams().filter((t) => t.matchId === created.id)).toEqual([
      { matchId: created.id, teamId: secondTeam.id },
    ]);
  });

  it('AC-05: teamIds con un equipo del que NO soy miembro responde 403', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));
    const foreignTeam = __seedTeam({ name: 'Ajenos', sport: 'futbol' });

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ teamIds: [foreignTeam.id] });

    expect(res.status).toBe(403);
  });

  it('AC-05: venueId inexistente en PATCH responde 404', async () => {
    const created = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app)
      .patch(`/api/matches/${created.id}`)
      .set('Authorization', bearer(owner))
      .send({ venueId: 'venue-inexistente' });

    expect(res.status).toBe(404);
  });

  it('AC-05: id malformado responde 400', async () => {
    const res = await request(app)
      .patch('/api/matches/id%20con%20espacios%20y%20s%C3%ADmbolos!')
      .set('Authorization', bearer(owner))
      .send({ sport: 'basquetbol' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'error', message: 'El id del partido es inválido' });
  });
});
