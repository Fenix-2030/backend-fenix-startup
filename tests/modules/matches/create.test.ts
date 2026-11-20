import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  FUTURE_END,
  FUTURE_START,
  proposalBody,
  seedProposalWorld,
  type ProposalActors,
  type ProposalScenario,
  freezeMatchesClock,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __seedTeam,
  __seedTeamMember,
  __seedVenue,
  __storedMatches,
  __storedMatchTeams,
} from '../../helpers/prismaMock';
import { SELF_PROPOSAL_MESSAGE } from '../../../src/modules/matches/service';

describe('POST /api/matches — proponer partido (SCRUM-39, AC-01..AC-07)', () => {
  // SCRUM-93: startAt ≤ now + 365 d; las fechas fijas de 2030 requieren un reloj fijo.
  beforeEach(() => {
    freezeMatchesClock();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  function expectNoRows(): void {
    expect(__storedMatches()).toHaveLength(0);
    expect(__storedMatchTeams()).toHaveLength(0);
  }

  it('AC-01: el capitán de A propone a B → 201 propuesto, ownerId=U, sides persistidos', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario));

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('success');
    const match = res.body.data;
    expect(match.status).toBe('propuesto');
    expect(match.sport).toBe('futbol');
    expect(match.startAt).toBe(FUTURE_START);
    expect(match.endAt).toBe(FUTURE_END);
    expect(match.ownerId).toBe(actors.proposer.id);
    // SCRUM-42: el owner se expone sin email.
    expect(match.owner).toEqual({ id: actors.proposer.id, name: actors.proposer.nombre });
    expect(match.venue).toEqual({
      id: scenario.venueId,
      name: 'Cancha Central',
      address: 'Av. Siempre Viva 742',
      city: 'Córdoba',
      // SCRUM-123: cancha sin comuna → null (campo aditivo).
      comuna: null,
      // SCRUM-222: cancha sin precio → null (campo aditivo).
      price: null,
    });
    expect(match.teams).toEqual([
      { id: scenario.proposerTeamId, name: 'Los Pumas', sport: 'futbol', logoUrl: null, side: 'proponente' },
      { id: scenario.rivalTeamId, name: 'Los Tigres', sport: 'futbol', logoUrl: null, side: 'rival' },
    ]);
    expect(match.viewer).toEqual({
      isOwner: true,
      myTeamSide: 'proponente',
      canAccept: false,
      canReject: false,
      canCancel: true,
    });

    const stored = __storedMatches();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ ownerId: actors.proposer.id, status: 'propuesto' });
    expect(__storedMatchTeams()).toEqual(
      expect.arrayContaining([
        { matchId: stored[0].id, teamId: scenario.proposerTeamId, side: 'proponente' },
        { matchId: stored[0].id, teamId: scenario.rivalTeamId, side: 'rival' },
      ]),
    );
    expect(__storedMatchTeams()).toHaveLength(2);
  });

  it.each([
    { desc: '29-feb de año bisiesto (2032)', startAt: '2032-02-29T19:00:00.000Z', endAt: '2032-02-29T20:30:00.000Z' },
    { desc: '31-dic 23:30', startAt: '2030-12-31T23:30:00.000Z', endAt: '2031-01-01T00:30:00.000Z' },
  ])('SCRUM-90 AC-2: fecha límite válida $desc → 201 con la misma fecha', async ({ startAt, endAt }) => {
    // SCRUM-93: reloj a 30 días del partido, dentro del horizonte de 365 d.
    freezeMatchesClock(new Date(Date.parse(startAt) - 30 * 86_400_000));
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { startAt, endAt }));

    expect(res.status).toBe(201);
    expect(res.body.data.startAt).toBe(startAt);
    expect(res.body.data.endAt).toBe(endAt);
  });

  it('AC-01: el proponente NO necesita ser miembro del rival', async () => {
    const match = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));
    expect(match.status).toBe('propuesto');
  });

  it('AC-01: ser jugador (no capitán) del rival no impide proponer', async () => {
    __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposer.id, role: 'jugador' });

    const match = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));
    expect(match.status).toBe('propuesto');
  });

  it('AC-02: un jugador (no capitán) de A recibe 403 y no se crean filas', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposerPlayer))
      .send(proposalBody(scenario));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ status: 'error', message: 'Solo el capitán puede proponer partidos' });
    expectNoRows();
  });

  it('AC-03: un NO miembro de A recibe 403 y no se crean filas', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.outsider))
      .send(proposalBody(scenario));

    expect(res.status).toBe(403);
    expectNoRows();
  });

  it('AC-03: el capitán del rival no puede proponer en nombre de A (403)', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.rivalCaptain))
      .send(proposalBody(scenario));

    expect(res.status).toBe(403);
    expectNoRows();
  });

  interface InvalidCase {
    desc: string;
    build: (s: ProposalScenario) => Record<string, unknown>;
    field: string;
  }

  const INVALID_CASES: InvalidCase[] = [
    { desc: 'mismo id en los dos lados', build: (s) => proposalBody(s, { rivalTeamId: s.proposerTeamId }), field: 'rivalTeamId' },
    { desc: 'proposerTeamId ausente', build: (s) => proposalBody(s, { proposerTeamId: undefined }), field: 'proposerTeamId' },
    { desc: 'rivalTeamId ausente', build: (s) => proposalBody(s, { rivalTeamId: undefined }), field: 'rivalTeamId' },
    { desc: 'proposerTeamId malformado', build: (s) => proposalBody(s, { proposerTeamId: '../x' }), field: 'proposerTeamId' },
    { desc: 'rivalTeamId malformado', build: (s) => proposalBody(s, { rivalTeamId: 'a b' }), field: 'rivalTeamId' },
    { desc: 'rivalTeamId no string', build: (s) => proposalBody(s, { rivalTeamId: 42 }), field: 'rivalTeamId' },
    { desc: 'teamIds (contrato SCRUM-17) presente', build: (s) => proposalBody(s, { teamIds: [s.proposerTeamId, s.rivalTeamId] }), field: 'teamIds' },
    { desc: 'teamIds solo (sin proposer/rival)', build: (s) => ({ sport: 'futbol', venueId: s.venueId, startAt: FUTURE_START, endAt: FUTURE_END, teamIds: [s.proposerTeamId] }), field: 'teamIds' },
    { desc: 'sport inválido (tenis)', build: (s) => proposalBody(s, { sport: 'tenis' }), field: 'sport' },
    { desc: 'sport en mayúsculas', build: (s) => proposalBody(s, { sport: 'FUTBOL' }), field: 'sport' },
    { desc: 'sport ausente', build: (s) => proposalBody(s, { sport: undefined }), field: 'sport' },
    { desc: 'startAt ≥ endAt', build: (s) => proposalBody(s, { startAt: FUTURE_END, endAt: FUTURE_START }), field: 'endAt' },
    { desc: 'startAt en el pasado', build: (s) => proposalBody(s, { startAt: '2020-01-15T18:00:00.000Z' }), field: 'startAt' },
    { desc: 'startAt basura', build: (s) => proposalBody(s, { startAt: 'mañana' }), field: 'startAt' },
    { desc: 'endAt inválido', build: (s) => proposalBody(s, { endAt: 'no-es-fecha' }), field: 'endAt' },
    { desc: 'startAt inexistente 30-feb (SCRUM-90)', build: (s) => proposalBody(s, { startAt: '2030-02-30T19:00:00.000Z', endAt: '2030-03-05T19:00:00.000Z' }), field: 'startAt' },
    { desc: 'startAt inexistente 31-abr (SCRUM-90)', build: (s) => proposalBody(s, { startAt: '2030-04-31T19:00:00.000Z', endAt: '2030-05-05T19:00:00.000Z' }), field: 'startAt' },
    { desc: 'startAt 29-feb de 2031, no bisiesto (SCRUM-90)', build: (s) => proposalBody(s, { startAt: '2031-02-29T19:00:00.000Z', endAt: '2031-03-05T19:00:00.000Z' }), field: 'startAt' },
    { desc: 'startAt hora 24:30 (SCRUM-90)', build: (s) => proposalBody(s, { startAt: '2030-01-15T24:30:00.000Z', endAt: '2030-01-20T19:00:00.000Z' }), field: 'startAt' },
    { desc: 'endAt inexistente 30-feb (SCRUM-90)', build: (s) => proposalBody(s, { startAt: '2030-02-28T19:00:00.000Z', endAt: '2030-02-30T19:00:00.000Z' }), field: 'endAt' },
    { desc: 'venueId malformado', build: (s) => proposalBody(s, { venueId: '../etc/passwd' }), field: 'venueId' },
  ];

  it.each(INVALID_CASES)('AC-04: 400 errors[] (field=$field) sin filas — $desc', async ({ build, field }) => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(build(scenario));

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Datos de partido inválidos');
    expect(res.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field })]));
    expectNoRows();
  });

  it('AC-05: cancha inexistente → 404 "Cancha no encontrada"', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { venueId: 'venue-inexistente' }));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Cancha no encontrada' });
    expectNoRows();
  });

  it('AC-05: cancha archivada → 404', async () => {
    const archived = __seedVenue({ name: 'Vieja', ownerId: actors.outsider.id, archived: true });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { venueId: archived.id }));

    expect(res.status).toBe(404);
    expectNoRows();
  });

  it('AC-05: la cancha se valida ANTES que los equipos (orden del servicio)', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.outsider))
      .send(proposalBody(scenario, { venueId: 'venue-inexistente' }));

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Cancha no encontrada');
  });

  it.each([
    { desc: 'proponente inexistente', side: 'proposerTeamId' },
    { desc: 'rival inexistente', side: 'rivalTeamId' },
  ])('AC-05: $desc → 404 "Equipo no encontrado"', async ({ side }) => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { [side]: 'team-inexistente' }));

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    expectNoRows();
  });

  it('AC-05: proponente archivado → 404 (aunque sea capitán)', async () => {
    const archived = __seedTeam({ name: 'Retirados', sport: 'futbol', archived: true });
    __seedTeamMember({ teamId: archived.id, userId: actors.proposer.id, role: 'capitan' });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { proposerTeamId: archived.id }));

    expect(res.status).toBe(404);
    expectNoRows();
  });

  it('AC-05: rival archivado → 404', async () => {
    const archived = __seedTeam({ name: 'Retirados', sport: 'futbol', archived: true });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { rivalTeamId: archived.id }));

    expect(res.status).toBe(404);
    expectNoRows();
  });

  it('AC-05: un no-capitán con rival inexistente recibe 403 (proponente se valida antes que el rival)', async () => {
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposerPlayer))
      .send(proposalBody(scenario, { rivalTeamId: 'team-inexistente' }));

    expect(res.status).toBe(403);
  });

  it('AC-06: sport ≠ deporte del rival → 400 errors[sport]', async () => {
    const basket = __seedTeam({ name: 'Aros', sport: 'basquetbol' });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { rivalTeamId: basket.id }));

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'sport' })]);
    expectNoRows();
  });

  it('AC-06: sport ≠ deporte del proponente → 400 errors[sport]', async () => {
    const venue = __seedVenue({ name: 'Multi', sports: ['futbol', 'basquetbol'], ownerId: actors.outsider.id });
    const basketRival = __seedTeam({ name: 'Aros', sport: 'basquetbol' });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { sport: 'basquetbol', venueId: venue.id, rivalTeamId: basketRival.id }));

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'sport' })]);
    expectNoRows();
  });

  it('AC-06: sport no admitido por la cancha → 400 errors[sport]', async () => {
    const basketVenue = __seedVenue({ name: 'Solo básquet', sports: ['basquetbol'], ownerId: actors.outsider.id });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { venueId: basketVenue.id }));

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ field: 'sport' })]);
    expectNoRows();
  });

  it('AC-07: U capitán de A y de B propone A vs B → 400 errors[rivalTeamId]', async () => {
    const ownTeam = __seedTeam({ name: 'Mi otro equipo', sport: 'futbol' });
    __seedTeamMember({ teamId: ownTeam.id, userId: actors.proposer.id, role: 'capitan' });
    const res = await request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { rivalTeamId: ownTeam.id }));

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Datos de partido inválidos');
    expect(res.body.errors).toEqual([
      { field: 'rivalTeamId', message: SELF_PROPOSAL_MESSAGE },
    ]);
    expectNoRows();
  });

  it('SCRUM-24 (R2): dos PROPUESTAS superpuestas en la misma cancha → 201 ambas (solo un confirmado ocupa)', async () => {
    await createMatchViaApi(app, actors.proposer, proposalBody(scenario));
    await createMatchViaApi(app, actors.proposer, proposalBody(scenario));
    expect(__storedMatches()).toHaveLength(2);
  });
});
