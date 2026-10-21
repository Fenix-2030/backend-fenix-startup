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
  __seedTeam,
  __seedTeamMember,
  __seedVenue,
} from '../../helpers/prismaMock';

describe('GET /api/matches (SCRUM-17, AC-03)', () => {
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

  it('AC-03: lista partidos donde soy owner O miembro (sin los ajenos), orden startAt asc', async () => {
    // A: owner es owner (creado vía API, más tarde).
    const matchA = await createMatchViaApi(
      app,
      owner,
      validMatchBody(scenario, [scenario.teamId]),
    );
    // B: owner es solo miembro del equipo (creado antes: startAt más temprano).
    const earlyVenue = __seedVenue({ name: 'Cancha Temprana', ownerId: member.id });
    const earlyTeam = __seedTeam({ name: 'Madrugadores', sport: 'futbol' });
    __seedTeamMember({ teamId: earlyTeam.id, userId: member.id, role: 'capitan' });
    __seedTeamMember({ teamId: earlyTeam.id, userId: owner.id, role: 'jugador' });
    const matchB = await createMatchViaApi(app, member, {
      ...validMatchBody({ venueId: earlyVenue.id, teamId: earlyTeam.id }, [earlyTeam.id]),
      startAt: '2029-05-01T18:00:00.000Z', // B es más temprano que A
      endAt: '2029-05-01T19:00:00.000Z',
    });
    // C: ajeno a owner y a member (foreign es owner).
    const foreignVenue = __seedVenue({ name: 'Cancha Ajena', ownerId: foreign.id });
    const foreignTeam = __seedTeam({ name: 'Extranjeros', sport: 'futbol' });
    __seedTeamMember({ teamId: foreignTeam.id, userId: foreign.id, role: 'capitan' });
    const matchC = await createMatchViaApi(
      app,
      foreign,
      validMatchBody({ venueId: foreignVenue.id, teamId: foreignTeam.id }, [foreignTeam.id]),
    );

    const res = await request(app).get('/api/matches').set('Authorization', bearer(owner));

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const ids = (res.body.data.matches as { id: string }[]).map((m) => m.id);
    expect(ids).toEqual([matchB.id, matchA.id]); // startAt asc: B antes que A
    expect(ids).not.toContain(matchC.id);
  });

  it('AC-03: ?status=cancelado filtra solo los de ese estado', async () => {
    const match = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));
    __seedMatch({
      venueId: scenario.venueId,
      ownerId: owner.id,
      status: 'cancelado',
      startAt: new Date('2029-01-01T18:00:00.000Z'),
      endAt: new Date('2029-01-01T19:00:00.000Z'),
    });

    const res = await request(app)
      .get('/api/matches?status=cancelado')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(200);
    const matches = res.body.data.matches as { id: string; status: string }[];
    expect(matches).toHaveLength(1);
    expect(matches[0].status).toBe('cancelado');
    expect(matches[0].id).not.toBe(match.id);
  });

  it('AC-03: ?status=x responde 400 con errors[] (field status)', async () => {
    const res = await request(app).get('/api/matches?status=x').set('Authorization', bearer(owner));

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'status' })]),
    );
  });

  it('AC-03: ?status con mayúsculas es 400 (enum wire lowercase exacto)', async () => {
    const res = await request(app)
      .get('/api/matches?status=PROPUESTO')
      .set('Authorization', bearer(owner));

    expect(res.status).toBe(400);
  });

  it('AC-03: devuelve { matches: [] } cuando no participo en ninguno', async () => {
    await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app).get('/api/matches').set('Authorization', bearer(foreign));

    expect(res.status).toBe(200);
    expect(res.body.data.matches).toEqual([]);
  });

  it('AC-03: el miembro (no owner) ve el partido del equipo al que pertenece', async () => {
    const match = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));

    const res = await request(app).get('/api/matches').set('Authorization', bearer(member));

    expect(res.status).toBe(200);
    const ids = (res.body.data.matches as { id: string }[]).map((m) => m.id);
    expect(ids).toContain(match.id);
  });

  it('AC-03: ordena por startAt asc también entre partidos de distinto owner', async () => {
    const second = await createMatchViaApi(app, owner, validMatchBody(scenario, [scenario.teamId]));
    const early = await createMatchViaApi(app, member, {
      ...validMatchBody(scenario, [scenario.teamId]),
      startAt: '2029-05-01T18:00:00.000Z',
      endAt: '2029-05-01T19:00:00.000Z',
    });

    const res = await request(app).get('/api/matches').set('Authorization', bearer(owner));

    expect(res.status).toBe(200);
    const ids = (res.body.data.matches as { id: string }[]).map((m) => m.id);
    expect(ids).toEqual([early.id, second.id]);
  });
});
