import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  proposalBody,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
  type TestUser,
  freezeMatchesClock,
} from '../../helpers/matchesTestUtils';
import { __resetMockPrisma, __seedTeamMember } from '../../helpers/prismaMock';

describe('GET /api/matches/:matchId (SCRUM-17 AC-04 + viewer SCRUM-39 AC-19)', () => {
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

  function detail(user: TestUser, matchId: string): request.Test {
    return request(app).get(`/api/matches/${matchId}`).set('Authorization', bearer(user));
  }

  it('AC-04: el owner obtiene 200 con MatchDetail completo (teams con side)', async () => {
    const created = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));

    const res = await detail(actors.proposer, created.id as string);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const match = res.body.data;
    expect(Object.keys(match).sort()).toEqual(
      [
        'cancellation',
        'closure',
        'createdAt',
        'endAt',
        'id',
        'message',
        'owner',
        'ownerId',
        'sport',
        'startAt',
        'status',
        'teams',
        'updatedAt',
        'venue',
        'viewer',
      ].sort(),
    );
    expect(match.teams.map((t: { side: string }) => t.side)).toEqual(['proponente', 'rival']);
  });

  it.each([
    { who: 'proposerPlayer', expected: 200 },
    { who: 'rivalCaptain', expected: 200 },
    { who: 'rivalPlayer', expected: 200 },
    { who: 'outsider', expected: 404 },
  ] as const)('AC-04: $who → $expected', async ({ who, expected }) => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const res = await detail(actors[who], match.id);

    expect(res.status).toBe(expected);
    if (expected === 404) {
      expect(res.body).toEqual({ status: 'error', message: 'Partido no encontrado' });
    }
  });

  it('AC-04: inexistente → 404; id malformado → 400', async () => {
    const missing = await detail(actors.proposer, 'match-inexistente');
    const malformed = await request(app)
      .get('/api/matches/id%20con%20espacios!')
      .set('Authorization', bearer(actors.proposer));

    expect(missing.status).toBe(404);
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ status: 'error', message: 'El id del partido es inválido' });
  });

  describe('AC-19: bloque viewer', () => {
    it('propuesto: R canAccept=canReject=true, canCancel=false, myTeamSide=rival', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await detail(actors.rivalCaptain, match.id);

      expect(res.body.data.viewer).toEqual({
        isOwner: false,
        myTeamSide: 'rival',
        canAccept: true,
        canReject: true,
        canCancel: false,
      });
    });

    it('propuesto: owner isOwner=true, canCancel=true, canAccept=false', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await detail(actors.proposer, match.id);

      expect(res.body.data.viewer).toEqual({
        isOwner: true,
        myTeamSide: 'proponente',
        canAccept: false,
        canReject: false,
        canCancel: true,
      });
    });

    it('propuesto: jugador de B → todos los can* en false (myTeamSide rival)', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await detail(actors.rivalPlayer, match.id);

      expect(res.body.data.viewer).toEqual({
        isOwner: false,
        myTeamSide: 'rival',
        canAccept: false,
        canReject: false,
        canCancel: false,
      });
    });

    it.each(['rechazado', 'cancelado'])('%s: todos los can* en false para owner y R', async (status) => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { status });

      const asOwner = await detail(actors.proposer, match.id);
      const asR = await detail(actors.rivalCaptain, match.id);

      for (const res of [asOwner, asR]) {
        expect(res.body.data.viewer).toMatchObject({ canAccept: false, canReject: false, canCancel: false });
      }
      expect(asOwner.body.data.viewer.isOwner).toBe(true);
    });

    it('confirmado: el owner puede cancelar; R ya no puede responder', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado' });

      const asOwner = await detail(actors.proposer, match.id);
      const asR = await detail(actors.rivalCaptain, match.id);

      expect(asOwner.body.data.viewer.canCancel).toBe(true);
      expect(asR.body.data.viewer).toMatchObject({ canAccept: false, canReject: false });
    });

    it('miembro de los dos equipos: myTeamSide=rival si es capitán del rival, si no proponente', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      __seedTeamMember({ teamId: scenario.proposerTeamId, userId: actors.rivalCaptain.id, role: 'jugador' });
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposerPlayer.id, role: 'jugador' });

      const asR = await detail(actors.rivalCaptain, match.id);
      const asBoth = await detail(actors.proposerPlayer, match.id);

      expect(asR.body.data.viewer.myTeamSide).toBe('rival');
      expect(asR.body.data.viewer.canAccept).toBe(true);
      expect(asBoth.body.data.viewer.myTeamSide).toBe('proponente');
      expect(asBoth.body.data.viewer.canAccept).toBe(false);
    });
  });
});
