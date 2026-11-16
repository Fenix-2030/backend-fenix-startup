import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  proposalBody,
  seedLegacyMatch,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
  freezeMatchesClock,
  FUTURE_START,
  MATCHES_TEST_NOW,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __storedMatchById,
  __storedMatches,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';

describe('DELETE /api/matches/:matchId — cancelación (SCRUM-39, AC-13)', () => {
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

  it('AC-13: el owner cancela un propuesto → 204; soft (la fila se conserva) y GET muestra cancelado', async () => {
    const created = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));

    const del = await request(app)
      .delete(`/api/matches/${created.id}`)
      .set('Authorization', bearer(actors.proposer));

    expect(del.status).toBe(204);
    expect(del.body).toEqual({});
    expect(__storedMatches()).toHaveLength(1);
    expect(__storedMatchById(created.id as string)?.status).toBe('cancelado');

    const get = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(actors.rivalCaptain));
    expect(get.status).toBe(200);
    expect(get.body.data.status).toBe('cancelado');
    expect(get.body.data.viewer).toMatchObject({ canAccept: false, canReject: false, canCancel: false });
  });

  it('AC-13: el owner cancela un confirmado → 204', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id, { status: 'confirmado' });

    const res = await request(app)
      .delete(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.proposer));

    expect(res.status).toBe(204);
    expect(__storedMatchById(match.id)?.status).toBe('cancelado');
  });

  it('AC-13: repetir el DELETE es idempotente (204 de nuevo)', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const first = await request(app).delete(`/api/matches/${match.id}`).set('Authorization', bearer(actors.proposer));
    const second = await request(app).delete(`/api/matches/${match.id}`).set('Authorization', bearer(actors.proposer));

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(__storedMatchById(match.id)?.status).toBe('cancelado');
  });

  it('AC-13: cancelar un rechazado → 409 sin cambios', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id, { status: 'rechazado' });

    const res = await request(app)
      .delete(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.proposer));

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: 'El partido no se puede cancelar en este estado' });
    expect(__storedMatchById(match.id)?.status).toBe('rechazado');
  });

  it('AC-13 + SCRUM-19 AC-03: el capitán rival sobre un propuesto → 403 sin cambios (lo rechaza, no lo cancela)', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const res = await request(app)
      .delete(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.rivalCaptain));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Un partido propuesto lo cancela quien lo propuso; tú puedes rechazarlo',
    });
    expect(__storedMatchById(match.id)?.status).toBe('propuesto');
  });

  it('AC-13: un jugador del proponente (participante no owner) → 403', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const res = await request(app)
      .delete(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.proposerPlayer));

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ status: 'error', message: 'Solo los capitanes pueden cancelar el partido' });
  });

  it('AC-13: un no participante → 404 (sin leak)', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);

    const res = await request(app)
      .delete(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.outsider));

    expect(res.status).toBe(404);
    expect(__storedMatchById(match.id)?.status).toBe('propuesto');
  });

  it('AC-13 + SCRUM-19: la transición usa updateMany condicionado al estado, al owner y a startAt > now', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);
    const spy = jest.spyOn(mockPrisma.match, 'updateMany');
    const updateSpy = jest.spyOn(mockPrisma.match, 'update');

    await request(app).delete(`/api/matches/${match.id}`).set('Authorization', bearer(actors.proposer));

    expect(spy).toHaveBeenCalledWith({
      where: { id: match.id, status: 'propuesto', closureStatus: null, startAt: { gt: MATCHES_TEST_NOW }, ownerId: actors.proposer.id },
      data: {
        status: 'cancelado',
        cancelledAt: MATCHES_TEST_NOW,
        cancelledById: actors.proposer.id,
        lateCancellation: false,
      },
    });
    expect(updateSpy).not.toHaveBeenCalled();
    spy.mockRestore();
    updateSpy.mockRestore();
  });

  it('AC-13: si el partido desaparece entre el updateMany y la relectura → 404', async () => {
    const match = seedSidedMatch(scenario, actors.proposer.id);
    const updateMany = jest.spyOn(mockPrisma.match, 'updateMany').mockResolvedValueOnce({ count: 0 });
    const original = mockPrisma.match.findUnique.bind(mockPrisma.match);
    const findUnique = jest
      .spyOn(mockPrisma.match, 'findUnique')
      .mockImplementationOnce(original)
      .mockResolvedValueOnce(null);

    const res = await request(app)
      .delete(`/api/matches/${match.id}`)
      .set('Authorization', bearer(actors.proposer));

    expect(res.status).toBe(404);
    updateMany.mockRestore();
    findUnique.mockRestore();
  });

  it('AC-20: el owner puede cancelar un partido legado (side NULL)', async () => {
    const legacy = seedLegacyMatch(scenario, actors.proposer.id, { startAt: new Date(FUTURE_START) });

    const res = await request(app)
      .delete(`/api/matches/${legacy.id}`)
      .set('Authorization', bearer(actors.proposer));

    expect(res.status).toBe(204);
    expect(__storedMatchById(legacy.id)?.status).toBe('cancelado');
  });

  it('partido inexistente → 404; id malformado → 400', async () => {
    const missing = await request(app)
      .delete('/api/matches/match-inexistente')
      .set('Authorization', bearer(actors.proposer));
    const malformed = await request(app)
      .delete('/api/matches/id%20malo!')
      .set('Authorization', bearer(actors.proposer));

    expect(missing.status).toBe(404);
    expect(malformed.status).toBe(400);
    expect(malformed.body).toEqual({ status: 'error', message: 'El id del partido es inválido' });
  });
});
