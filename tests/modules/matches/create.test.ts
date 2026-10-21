import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  FUTURE_END,
  FUTURE_START,
  seedMatchScenario,
  seedUser,
  validMatchBody,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import { __resetMockPrisma, __seedTeam, __seedTeamMember, __seedVenue, __storedMatches } from '../../helpers/prismaMock';

describe('POST /api/matches (SCRUM-17, AC-01/AC-02/AC-09)', () => {
  let app: ReturnType<typeof createTestApp>;
  let user: TestUser;
  let scenario: { venueId: string; teamId: string };

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    user = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    scenario = seedMatchScenario(user);
  });

  it('AC-01: crea el partido y responde 201 con MatchDetail completo (envelope success)', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(validMatchBody(scenario, [scenario.teamId]));

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('success');
    const match = res.body.data;
    expect(typeof match.id).toBe('string');
    expect(match.sport).toBe('futbol');
    expect(match.status).toBe('propuesto');
    expect(match.startAt).toBe(FUTURE_START);
    expect(match.endAt).toBe(FUTURE_END);
    expect(match.venue).toEqual({
      id: scenario.venueId,
      name: 'Cancha Central',
      address: 'Av. Siempre Viva 742',
      city: 'Córdoba',
    });
    expect(match.teams).toEqual([
      { id: scenario.teamId, name: 'Los Pumas', sport: 'futbol', logoUrl: null },
    ]);
    expect(match.ownerId).toBe(user.id);
    expect(match.owner).toEqual({ id: user.id, email: user.email, name: user.nombre });
    expect(__storedMatches()).toHaveLength(1);
    expect(__storedMatches()[0].ownerId).toBe(user.id);
    expect(__storedMatches()[0].status).toBe('propuesto');
  });

  it('AC-01: acepta 2 equipos (1..2) y persiste ambos enlaces match_teams', async () => {
    const secondTeam = __seedTeam({ name: 'Los Tigres', sport: 'futbol' });
    __seedTeamMember({ teamId: secondTeam.id, userId: user.id, role: 'jugador' });

    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(validMatchBody(scenario, [scenario.teamId, secondTeam.id]));

    expect(res.status).toBe(201);
    expect(res.body.data.teams).toHaveLength(2);
  });

  it('AC-09 (MVP documentado): dos partidos superpuestos en la misma cancha reciben 201 ambos (sin validación de solapamiento)', async () => {
    const otherUser = await seedUser('otro@fenix.app', 'Otro Capitán');
    const otherScenario = seedMatchScenario(otherUser);

    const first = await createMatchViaApi(app, user, validMatchBody(scenario, [scenario.teamId]));
    const second = await createMatchViaApi(
      app,
      otherUser,
      validMatchBody({ venueId: otherScenario.venueId, teamId: otherScenario.teamId }, [
        otherScenario.teamId,
      ]),
    );

    expect(first.id).toBeDefined();
    expect(second.id).toBeDefined();
    expect(__storedMatches()).toHaveLength(2);
  });

  interface InvalidCase {
    desc: string;
    build: (s: { venueId: string; teamId: string }) => Record<string, unknown>;
    field: string;
  }

  const INVALID_CASES: InvalidCase[] = [
    { desc: 'sport inválido (tenis)', build: (s) => ({ ...validMatchBody(s, ['t1']), sport: 'tenis' }), field: 'sport' },
    { desc: 'sport en mayúsculas (enum wire lowercase exacto)', build: (s) => ({ ...validMatchBody(s, ['t1']), sport: 'FUTBOL' }), field: 'sport' },
    { desc: 'sport ausente', build: (s) => ({ venueId: s.venueId, startAt: FUTURE_START, endAt: FUTURE_END, teamIds: ['t1'] }), field: 'sport' },
    { desc: 'startAt ≥ endAt', build: (s) => ({ ...validMatchBody(s, ['t1']), startAt: FUTURE_END, endAt: FUTURE_START }), field: 'endAt' },
    { desc: 'startAt == endAt', build: (s) => ({ ...validMatchBody(s, ['t1']), startAt: FUTURE_START, endAt: FUTURE_START }), field: 'endAt' },
    { desc: 'startAt en el pasado', build: (s) => ({ ...validMatchBody(s, ['t1']), startAt: '2020-01-15T18:00:00.000Z', endAt: FUTURE_END }), field: 'startAt' },
    { desc: 'startAt no ISO (formato no UTC)', build: (s) => ({ ...validMatchBody(s, ['t1']), startAt: '15/01/2030 18:00' }), field: 'startAt' },
    { desc: 'startAt basura', build: (s) => ({ ...validMatchBody(s, ['t1']), startAt: 'mañana' }), field: 'startAt' },
    { desc: 'endAt inválido', build: (s) => ({ ...validMatchBody(s, ['t1']), endAt: 'no-es-fecha' }), field: 'endAt' },
    { desc: 'teamIds vacío', build: (s) => ({ ...validMatchBody(s, ['t1']), teamIds: [] }), field: 'teamIds' },
    { desc: 'teamIds con 3 ids', build: (s) => ({ ...validMatchBody(s, ['t1']), teamIds: ['a', 'b', 'c'] }), field: 'teamIds' },
    { desc: 'teamIds con repetidos', build: (s) => ({ ...validMatchBody(s, ['t1']), teamIds: ['x1', 'x1'] }), field: 'teamIds' },
    { desc: 'teamIds no array', build: (s) => ({ ...validMatchBody(s, ['t1']), teamIds: 'x1' }), field: 'teamIds' },
    { desc: 'teamIds ausente', build: (s) => ({ sport: 'futbol', venueId: s.venueId, startAt: FUTURE_START, endAt: FUTURE_END }), field: 'teamIds' },
    { desc: 'venueId ausente', build: (s) => ({ ...validMatchBody(s, ['t1']), venueId: undefined }), field: 'venueId' },
    { desc: 'venueId malformado', build: (s) => ({ ...validMatchBody(s, ['t1']), venueId: '../etc/passwd' }), field: 'venueId' },
  ];

  it.each(INVALID_CASES)('AC-02: 400 con errors[] (field=$field) y NO crea fila — $desc', async ({ build, field }) => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(build(scenario));

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Datos de partido inválidos');
    expect(res.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field })]));
    expect(__storedMatches()).toHaveLength(0);
  });

  it('AC-02: 404 cuando venueId no existe (sin distinguir de archivada)', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(validMatchBody({ venueId: 'venue-inexistente', teamId: scenario.teamId }, [scenario.teamId]));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Cancha no encontrada' });
    expect(__storedMatches()).toHaveLength(0);
  });

  it('AC-02: 404 cuando la cancha está archivada', async () => {
    const archivedVenue = __seedVenue({
      name: 'Cancha Vieja',
      ownerId: user.id,
      archived: true,
    });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(validMatchBody({ venueId: archivedVenue.id, teamId: scenario.teamId }, [scenario.teamId]));

    expect(res.status).toBe(404);
    expect(__storedMatches()).toHaveLength(0);
  });

  it('AC-02: 404 cuando algún teamId no existe', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(validMatchBody(scenario, [scenario.teamId, 'team-inexistente']));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    expect(__storedMatches()).toHaveLength(0);
  });

  it('AC-02: 404 cuando el equipo está archivado', async () => {
    const archivedTeam = __seedTeam({ name: 'Retirados', sport: 'futbol', archived: true });
    __seedTeamMember({ teamId: archivedTeam.id, userId: user.id });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(validMatchBody(scenario, [archivedTeam.id]));

    expect(res.status).toBe(404);
    expect(__storedMatches()).toHaveLength(0);
  });

  it('AC-02: 403 cuando el usuario NO es miembro del equipo declarado', async () => {
    const foreignTeam = __seedTeam({ name: 'Ajenos', sport: 'futbol' });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(user))
      .send(validMatchBody(scenario, [scenario.teamId, foreignTeam.id]));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Debés ser miembro de los equipos participantes',
    });
    expect(__storedMatches()).toHaveLength(0);
  });
});
