import request from 'supertest';
import { buildListWhere } from '../../../src/modules/matches/service';
import {
  bearer,
  createTestApp,
  seedLegacyMatch,
  seedProposalWorld,
  seedSidedMatch,
  seedUser,
  type ProposalActors,
  type ProposalScenario,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __seedTeam,
  __seedTeamMember,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';

interface SummaryBody {
  id: string;
  status: string;
  viewer: { canAccept: boolean; canReject: boolean; canCancel: boolean; isOwner: boolean; myTeamSide: string | null };
}

describe('GET /api/matches — listado y bandeja paginados (SCRUM-39, AC-16..AC-18)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  function list(user: TestUser, qs = ''): request.Test {
    return request(app).get(`/api/matches${qs}`).set('Authorization', bearer(user));
  }

  function ids(body: { data: { matches: SummaryBody[] } }): string[] {
    return body.data.matches.map((m) => m.id);
  }

  /** Escenario AC-16: 2 propuestos → B, 1 confirmado → B, 1 propuesto → C. */
  async function seedInbox(): Promise<{ early: string; late: string; confirmed: string; toC: string }> {
    const teamC = __seedTeam({ name: 'Los Cóndores', sport: 'futbol' });
    const captainC = await seedUser('capitan.c@fenix.app', 'Capitán C');
    __seedTeamMember({ teamId: teamC.id, userId: captainC.id, role: 'capitan' });
    // Se siembra el tardío primero para probar que el orden es por startAt, no por inserción.
    const late = seedSidedMatch(scenario, actors.proposer.id, { startAt: new Date('2030-03-01T18:00:00.000Z') });
    const early = seedSidedMatch(scenario, actors.proposer.id, { startAt: new Date('2030-02-01T18:00:00.000Z') });
    const confirmed = seedSidedMatch(scenario, actors.proposer.id, {
      status: 'confirmado',
      startAt: new Date('2030-01-20T18:00:00.000Z'),
    });
    const toC = seedSidedMatch(scenario, actors.proposer.id, {
      rivalTeamId: teamC.id,
      startAt: new Date('2030-01-10T18:00:00.000Z'),
    });
    return { early: early.id, late: late.id, confirmed: confirmed.id, toC: toC.id };
  }

  it('AC-16: bandeja ?scope=received&status=propuesto → los 2 de B, asc por startAt, total=2 (R y J)', async () => {
    const inbox = await seedInbox();

    const asR = await list(actors.rivalCaptain, '?scope=received&status=propuesto');
    const asJ = await list(actors.rivalPlayer, '?scope=received&status=propuesto');

    for (const res of [asR, asJ]) {
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(ids(res.body)).toEqual([inbox.early, inbox.late]);
      expect(res.body.data).toMatchObject({ total: 2, limit: 20, offset: 0 });
    }
    expect((asR.body.data.matches as SummaryBody[]).every((m) => m.viewer.canAccept && m.viewer.canReject)).toBe(true);
    expect((asJ.body.data.matches as SummaryBody[]).every((m) => !m.viewer.canAccept && !m.viewer.canReject)).toBe(true);
  });

  it('AC-16: el proponente no ve sus propuestas en received (solo en sent/all)', async () => {
    await seedInbox();

    const res = await list(actors.proposer, '?scope=received');

    expect(res.status).toBe(200);
    expect(res.body.data.matches).toEqual([]);
    expect(res.body.data.total).toBe(0);
  });

  it('AC-16: received sin status incluye el confirmado hacia B', async () => {
    const inbox = await seedInbox();

    const res = await list(actors.rivalCaptain, '?scope=received');

    expect(ids(res.body)).toEqual([inbox.confirmed, inbox.early, inbox.late]);
    expect(res.body.data.total).toBe(3);
  });

  it('AC-17: limit=1&offset=1 → segundo elemento con total correcto', async () => {
    const inbox = await seedInbox();

    const res = await list(actors.rivalCaptain, '?scope=received&status=propuesto&limit=1&offset=1');

    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([inbox.late]);
    expect(res.body.data).toMatchObject({ total: 2, limit: 1, offset: 1 });
  });

  it('AC-17: offset más allá del total → página vacía con total real', async () => {
    await seedInbox();

    const res = await list(actors.rivalCaptain, '?scope=received&offset=10');

    expect(res.body.data.matches).toEqual([]);
    expect(res.body.data.total).toBe(3);
  });

  it('AC-17: empate de startAt → desempate estable por id asc', async () => {
    const at = new Date('2030-05-01T18:00:00.000Z');
    const a = seedSidedMatch(scenario, actors.proposer.id, { startAt: at });
    const b = seedSidedMatch(scenario, actors.proposer.id, { startAt: at });

    const res = await list(actors.rivalCaptain, '?scope=received');

    expect(ids(res.body)).toEqual([a.id, b.id].sort());
  });

  it.each([
    { qs: '?limit=0', field: 'limit' },
    { qs: '?limit=51', field: 'limit' },
    { qs: '?limit=abc', field: 'limit' },
    { qs: '?limit=1.5', field: 'limit' },
    { qs: '?offset=-1', field: 'offset' },
    { qs: '?offset=x', field: 'offset' },
    { qs: '?scope=x', field: 'scope' },
    { qs: '?scope=RECEIVED', field: 'scope' },
    { qs: '?status=X', field: 'status' },
    { qs: '?status=PROPUESTO', field: 'status' },
    { qs: '?scope=all&scope=sent', field: 'scope' },
  ])('AC-17: $qs → 400 errors[$field]', async ({ qs, field }) => {
    const res = await list(actors.rivalCaptain, qs);

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
    expect(res.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field })]));
  });

  it.each([
    '2026-02-30T10:00:00Z',
    'ayer',
    '2030-02-01T18:00Z',
  ])('SCRUM-175: from=%s → 400 con errors[from] y sin consultar la base', async (from) => {
    const findMany = jest.spyOn(mockPrisma.match, 'findMany');
    const count = jest.spyOn(mockPrisma.match, 'count');

    const res = await list(actors.rivalCaptain, `?from=${encodeURIComponent(from)}`);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'from', message: 'from debe ser una fecha ISO 8601' }]);
    expect(findMany).not.toHaveBeenCalled();
    expect(count).not.toHaveBeenCalled();
    findMany.mockRestore();
    count.mockRestore();
  });

  it.each(['from=a&from=b', 'from[x]=1'])('SCRUM-175: %s → 400 en from sin consultar la base', async (qs) => {
    const findMany = jest.spyOn(mockPrisma.match, 'findMany');

    const res = await list(actors.rivalCaptain, `?${qs}`);

    expect(res.status).toBe(400);
    expect((res.body.errors as { field: string }[]).map((e) => e.field)).toEqual(['from']);
    expect(findMany).not.toHaveBeenCalled();
    findMany.mockRestore();
  });

  it('SCRUM-175: from filtra startAt >= from (inclusivo) en el where de findMany y count, con status y scope', async () => {
    const inbox = await seedInbox();
    const findMany = jest.spyOn(mockPrisma.match, 'findMany');
    const count = jest.spyOn(mockPrisma.match, 'count');

    const res = await list(
      actors.rivalCaptain,
      '?scope=received&status=propuesto&from=2030-02-01T18:00:00Z&limit=5',
    );

    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([inbox.early, inbox.late]);
    expect(res.body.data).toMatchObject({ total: 2, limit: 5, offset: 0 });
    const where = findMany.mock.calls[0][0]?.where as { AND: unknown[] };
    expect(where.AND).toContainEqual({ startAt: { gte: new Date('2030-02-01T18:00:00.000Z') } });
    expect(where.AND).toContainEqual({ status: 'propuesto' });
    expect(count).toHaveBeenCalledWith({ where });
    findMany.mockRestore();
    count.mockRestore();
  });

  it('SCRUM-175: from posterior al primero lo excluye; sin from el where no cambia', async () => {
    const inbox = await seedInbox();

    const after = await list(actors.rivalCaptain, '?scope=received&from=2030-02-01T18:00:01Z');
    const without = await list(actors.rivalCaptain, '?scope=received');

    expect(ids(after.body)).toEqual([inbox.late]);
    expect(after.body.data.total).toBe(1);
    expect(ids(without.body)).toEqual([inbox.confirmed, inbox.early, inbox.late]);
  });

  it('SCRUM-175: sin from, el where es el mismo de siempre (sin AND ni startAt)', () => {
    expect(buildListWhere('u1', { scope: 'sent', status: null })).toEqual({ ownerId: 'u1' });
    expect(buildListWhere('u1', { scope: 'sent', status: 'confirmado' })).toEqual({
      AND: [{ ownerId: 'u1' }, { status: 'confirmado' }],
    });
    expect(buildListWhere('u1', { scope: 'sent', status: null, from: new Date('2030-01-01T00:00:00.000Z') })).toEqual({
      AND: [{ ownerId: 'u1' }, { startAt: { gte: new Date('2030-01-01T00:00:00.000Z') } }],
    });
  });

  it('AC-17: limit=50 y status=rechazado son válidos', async () => {
    const rejected = seedSidedMatch(scenario, actors.proposer.id, { status: 'rechazado' });

    const res = await list(actors.proposer, '?limit=50&status=rechazado');

    expect(res.status).toBe(200);
    expect(ids(res.body)).toEqual([rejected.id]);
  });

  it.each(['all', 'received', 'sent'])(
    'AC-17: scope=%s consulta con where SQL, orden total y paginación; count con el MISMO where',
    async (scope) => {
      await seedInbox();
      const findMany = jest.spyOn(mockPrisma.match, 'findMany');
      const count = jest.spyOn(mockPrisma.match, 'count');

      await list(actors.rivalCaptain, `?scope=${scope}&limit=5&offset=1`);

      expect(findMany).toHaveBeenCalledTimes(1);
      const args = findMany.mock.calls[0][0];
      expect(args.where).toBeDefined();
      expect(Object.keys(args.where ?? {}).length).toBeGreaterThan(0);
      expect(args.orderBy).toEqual([{ startAt: 'asc' }, { id: 'asc' }]);
      expect(args.skip).toBe(1);
      expect(args.take).toBe(5);
      expect(count).toHaveBeenCalledWith({ where: args.where });
      findMany.mockRestore();
      count.mockRestore();
    },
  );

  it('AC-17: el mock prohíbe match.findMany sin where (guard del test)', async () => {
    await expect(mockPrisma.match.findMany({})).rejects.toThrow('sin where');
  });

  it('AC-18: scope=all (default) = owner o miembro de cualquier equipo del partido, sin ajenos, asc', async () => {
    const inbox = await seedInbox();
    const foreignTeam = __seedTeam({ name: 'Ajenos', sport: 'futbol' });
    const foreignTeam2 = __seedTeam({ name: 'Ajenos 2', sport: 'futbol' });
    const foreign = seedSidedMatch(scenario, actors.outsider.id, {
      proposerTeamId: foreignTeam.id,
      rivalTeamId: foreignTeam2.id,
    });

    const asOwner = await list(actors.proposer);
    const asProposerPlayer = await list(actors.proposerPlayer);
    const asRivalPlayer = await list(actors.rivalPlayer, '?scope=all');

    const allMine = [inbox.toC, inbox.confirmed, inbox.early, inbox.late];
    expect(ids(asOwner.body)).toEqual(allMine);
    expect(asOwner.body.data.total).toBe(4);
    expect(ids(asProposerPlayer.body)).toEqual(allMine);
    expect(ids(asRivalPlayer.body)).toEqual([inbox.confirmed, inbox.early, inbox.late]);
    expect(ids(asOwner.body)).not.toContain(foreign.id);
  });

  it('AC-18: scope=all incluye partidos donde soy owner aunque no sea miembro de ningún equipo', async () => {
    const lonelyOwner = await seedUser('solo.owner@fenix.app', 'Owner Solo');
    const match = seedSidedMatch(scenario, lonelyOwner.id);

    const res = await list(lonelyOwner);

    expect(ids(res.body)).toEqual([match.id]);
    expect((res.body.data.matches as SummaryBody[])[0].viewer).toEqual({
      isOwner: true,
      myTeamSide: null,
      canAccept: false,
      canReject: false,
      canCancel: true,
    });
  });

  it('AC-18: scope=sent → solo ownerId=U', async () => {
    const inbox = await seedInbox();
    // R propone a A: R es owner de este; U solo es miembro (rival).
    const reverse = seedSidedMatch(scenario, actors.rivalCaptain.id, {
      proposerTeamId: scenario.rivalTeamId,
      rivalTeamId: scenario.proposerTeamId,
    });

    const asU = await list(actors.proposer, '?scope=sent');
    const asR = await list(actors.rivalCaptain, '?scope=sent');

    expect(ids(asU.body)).toEqual([inbox.toC, inbox.confirmed, inbox.early, inbox.late]);
    expect(ids(asU.body)).not.toContain(reverse.id);
    expect(ids(asR.body)).toEqual([reverse.id]);
  });

  it('AC-18: sin partidos → { matches: [], total: 0 }', async () => {
    const res = await list(actors.outsider);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ matches: [], total: 0, limit: 20, offset: 0 });
  });

  it('AC-20: un partido legado (side NULL) sale en all pero NO en received', async () => {
    const legacy = seedLegacyMatch(scenario, actors.proposer.id);

    const all = await list(actors.rivalCaptain, '?scope=all');
    const received = await list(actors.rivalCaptain, '?scope=received');

    expect(ids(all.body)).toEqual([legacy.id]);
    expect((all.body.data.matches as SummaryBody[])[0].viewer).toEqual({
      isOwner: false,
      myTeamSide: null,
      canAccept: false,
      canReject: false,
      canCancel: false,
    });
    expect(ids(received.body)).toEqual([]);
  });
});
