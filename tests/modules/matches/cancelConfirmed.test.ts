import request from 'supertest';
import {
  bearer,
  createTestApp,
  freezeMatchesClock,
  seedLegacyMatch,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __seedMatch,
  __seedMatchTeam,
  __seedTeamMember,
  __storedMatchById,
  __storedMatches,
  __storedTeamMembers,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-19 (Reservas C, match-path): ambos capitanes cancelan un confirmado
 * hasta la hora de inicio y queda el registro de cancelación (tardía si faltan
 * menos de 24 h). Unit con el mock de Prisma; la atomicidad, la concurrencia y
 * la liberación del horario se prueban en Postgres real
 * (tests/integration/matches.cancelConfirmed.int.test.ts).
 */
const NOW = new Date('2029-10-20T12:00:00.000Z');
const HOUR = 3600_000;
const DAY = 24 * HOUR;

const STARTED = 'El partido ya empezó y no se puede cancelar';
const CAPTAINS_ONLY = 'Solo los capitanes pueden cancelar el partido';
const RIVAL_PROPOSED = 'Un partido propuesto lo cancela quien lo propuso; tú puedes rechazarlo';
const NOT_CANCELLABLE = 'El partido no se puede cancelar en este estado';

describe('DELETE /api/matches/:matchId — cancelar un confirmado (SCRUM-19)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    freezeMatchesClock(NOW);
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function setRole(teamId: string, userId: string, role: string): void {
    const member = __storedTeamMembers().find((m) => m.teamId === teamId && m.userId === userId);
    if (!member) throw new Error('membresía no sembrada');
    member.role = role;
  }

  /** Fila VIVA del store (no copia) para simular escrituras concurrentes. */
  function storedRow(matchId: string): ReturnType<typeof __storedMatches>[number] | undefined {
    return __storedMatches().find((m) => m.id === matchId);
  }

  function del(user: TestUser, matchId: string): request.Test {
    return request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearer(user));
  }

  function detail(user: TestUser, matchId: string): request.Test {
    return request(app).get(`/api/matches/${matchId}`).set('Authorization', bearer(user));
  }

  function confirmedIn(ms: number): string {
    return seedSidedMatch(scenario, actors.proposer.id, {
      status: 'confirmado',
      startAt: new Date(NOW.getTime() + ms),
    }).id;
  }

  it('AC-01: el capitán rival cancela un confirmado a 3 días → 204 y cancellation {rival, ahora, late=false}', async () => {
    const matchId = confirmedIn(3 * DAY);

    const res = await del(actors.rivalCaptain, matchId);

    expect(res.status).toBe(204);
    expect(res.body).toEqual({});
    expect(__storedMatchById(matchId)).toMatchObject({
      status: 'cancelado',
      cancelledAt: NOW,
      cancelledById: actors.rivalCaptain.id,
      lateCancellation: false,
    });
    const get = await detail(actors.proposer, matchId);
    expect(get.status).toBe(200);
    expect(get.body.data.status).toBe('cancelado');
    expect(get.body.data.cancellation).toEqual({ byTeamSide: 'rival', at: NOW.toISOString(), late: false });
  });

  it.each([
    { label: 'a 10 h', ms: 10 * HOUR, late: true },
    { label: 'a 3 días', ms: 3 * DAY, late: false },
    { label: 'a exactamente 24 h', ms: DAY, late: false },
    { label: 'a 24 h menos 1 ms', ms: DAY - 1, late: true },
    { label: 'a 1 ms del inicio', ms: 1, late: true },
  ])('AC-02: el owner cancela un confirmado $label → late=$late, byTeamSide=proponente', async ({ ms, late }) => {
    const matchId = confirmedIn(ms);

    const res = await del(actors.proposer, matchId);

    expect(res.status).toBe(204);
    const get = await detail(actors.rivalCaptain, matchId);
    expect(get.body.data.cancellation).toEqual({ byTeamSide: 'proponente', at: NOW.toISOString(), late });
  });

  it('cancelar un PROPUESTO a 10 h nunca es tardío', async () => {
    const matchId = seedSidedMatch(scenario, actors.proposer.id, { startAt: new Date(NOW.getTime() + 10 * HOUR) }).id;

    expect((await del(actors.proposer, matchId)).status).toBe(204);
    expect(__storedMatchById(matchId)).toMatchObject({ status: 'cancelado', lateCancellation: false });
    expect((await detail(actors.proposer, matchId)).body.data.cancellation).toEqual({
      byTeamSide: 'proponente',
      at: NOW.toISOString(),
      late: false,
    });
  });

  it('AC-03: jugador del rival → 403; no participante → 404; sin cambios', async () => {
    const matchId = confirmedIn(3 * DAY);

    const player = await del(actors.rivalPlayer, matchId);
    const outsider = await del(actors.outsider, matchId);

    expect(player.status).toBe(403);
    expect(player.body).toEqual({ status: 'error', message: CAPTAINS_ONLY });
    expect(outsider.status).toBe(404);
    expect(outsider.body).toEqual({ status: 'error', message: 'Partido no encontrado' });
    expect(__storedMatchById(matchId)).toMatchObject({ status: 'confirmado', cancelledAt: null, cancelledById: null });
  });

  it('401 sin sesión', async () => {
    const matchId = confirmedIn(3 * DAY);
    const res = await request(app).delete(`/api/matches/${matchId}`);
    expect(res.status).toBe(401);
    expect(__storedMatchById(matchId)?.status).toBe('confirmado');
  });

  it('el capitán ACTUAL del proponente que no es el owner → 403; el owner (ya no capitán) sí cancela', async () => {
    // Transferencia de capitanía de A: proposerPlayer pasa a capitán, el owner a jugador.
    setRole(scenario.proposerTeamId, actors.proposer.id, 'jugador');
    setRole(scenario.proposerTeamId, actors.proposerPlayer.id, 'capitan');
    const matchId = confirmedIn(3 * DAY);

    const newCaptain = await del(actors.proposerPlayer, matchId);
    expect(newCaptain.status).toBe(403);
    expect(newCaptain.body.message).toBe(CAPTAINS_ONLY);

    expect((await del(actors.proposer, matchId)).status).toBe(204);
  });

  it('el owner que además es capitán del rival actúa como owner (cancela un propuesto)', async () => {
    __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposer.id, role: 'capitan' });
    const matchId = seedSidedMatch(scenario, actors.proposer.id).id;

    expect((await del(actors.proposer, matchId)).status).toBe(204);
    expect((await detail(actors.proposer, matchId)).body.data.cancellation.byTeamSide).toBe('proponente');
  });

  it('AC-04: owner y capitán rival con startAt == now → 409 "ya empezó", sin cambios, canCancel=false', async () => {
    const confirmed = confirmedIn(0);
    const proposed = seedSidedMatch(scenario, actors.proposer.id, { startAt: NOW }).id;

    for (const [user, matchId] of [
      [actors.proposer, confirmed],
      [actors.rivalCaptain, confirmed],
      [actors.proposer, proposed],
    ] as const) {
      const res = await del(user, matchId);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: STARTED });
      expect((await detail(user, matchId)).body.data.viewer.canCancel).toBe(false);
    }
    expect(__storedMatchById(confirmed)).toMatchObject({ status: 'confirmado', cancelledAt: null });
    expect(__storedMatchById(proposed)).toMatchObject({ status: 'propuesto', cancelledAt: null });
  });

  it('AC-04: un cancelado cuyo startAt ya pasó sigue respondiendo 204 sin pisar el registro', async () => {
    const at = new Date(NOW.getTime() - 2 * DAY);
    const match = __seedMatch({
      venueId: scenario.venueId,
      ownerId: actors.proposer.id,
      status: 'cancelado',
      startAt: new Date(NOW.getTime() - DAY),
      endAt: new Date(NOW.getTime() - DAY + HOUR),
      cancelledAt: at,
      cancelledById: actors.rivalCaptain.id,
      lateCancellation: true,
    });
    __seedMatchTeam({ matchId: match.id, teamId: scenario.proposerTeamId, side: 'proponente' });
    __seedMatchTeam({ matchId: match.id, teamId: scenario.rivalTeamId, side: 'rival' });
    const updateMany = jest.spyOn(mockPrisma.match, 'updateMany');

    expect((await del(actors.proposer, match.id)).status).toBe(204);
    expect((await del(actors.rivalCaptain, match.id)).status).toBe(204);

    expect(updateMany).not.toHaveBeenCalled();
    expect(__storedMatchById(match.id)).toMatchObject({
      cancelledAt: at,
      cancelledById: actors.rivalCaptain.id,
      lateCancellation: true,
    });
  });

  it('idempotencia: el segundo DELETE (del otro capitán) no sobrescribe el registro del primero', async () => {
    const matchId = confirmedIn(3 * DAY);

    expect((await del(actors.rivalCaptain, matchId)).status).toBe(204);
    expect((await del(actors.proposer, matchId)).status).toBe(204);

    expect(__storedMatchById(matchId)?.cancelledById).toBe(actors.rivalCaptain.id);
  });

  it('el capitán rival escribe con updateMany condicionado (confirmado, startAt > now, capitanía, no owner)', async () => {
    const matchId = confirmedIn(3 * DAY);
    const spy = jest.spyOn(mockPrisma.match, 'updateMany');

    await del(actors.rivalCaptain, matchId);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({
      where: {
        id: matchId,
        status: 'confirmado',
        closureStatus: null,
        startAt: { gt: NOW },
        ownerId: { not: actors.rivalCaptain.id },
        teams: { some: { side: 'rival', team: { members: { some: { userId: actors.rivalCaptain.id, role: 'capitan' } } } } },
      },
      data: { status: 'cancelado', cancelledAt: NOW, cancelledById: actors.rivalCaptain.id, lateCancellation: false },
    });
  });

  it('el capitán rival pierde la capitanía antes de escribir → 403 sin cambios', async () => {
    const matchId = confirmedIn(3 * DAY);
    const original = mockPrisma.teamMember.updateMany.bind(mockPrisma.teamMember);
    jest.spyOn(mockPrisma.teamMember, 'updateMany').mockImplementationOnce(async (args) => {
      // Degradación concurrente commiteada justo antes del lock de la membresía.
      setRole(scenario.rivalTeamId, actors.rivalCaptain.id, 'jugador');
      return original(args);
    });

    const res = await del(actors.rivalCaptain, matchId);

    expect(res.status).toBe(403);
    expect(res.body.message).toBe(CAPTAINS_ONLY);
    expect(__storedMatchById(matchId)?.status).toBe('confirmado');
  });

  it('el reloj llega a startAt entre el pre-chequeo y la escritura → 409 "ya empezó"', async () => {
    const matchId = confirmedIn(HOUR);
    jest
      .spyOn(clock, 'now')
      .mockReturnValueOnce(NOW) // pre-chequeo
      .mockReturnValueOnce(NOW) // writeNow inicial
      .mockReturnValue(new Date(NOW.getTime() + HOUR)); // tras los locks

    const res = await del(actors.rivalCaptain, matchId);

    expect(res.status).toBe(409);
    expect(res.body.message).toBe(STARTED);
    expect(__storedMatchById(matchId)?.status).toBe('confirmado');
  });

  it('un accept concurrente confirma el propuesto entre los dos UPDATE → se cancela el confirmado con el flag tardío correcto', async () => {
    const matchId = seedSidedMatch(scenario, actors.proposer.id, { startAt: new Date(NOW.getTime() + 10 * HOUR) }).id;
    const original = mockPrisma.match.updateMany.bind(mockPrisma.match);
    jest.spyOn(mockPrisma.match, 'updateMany').mockImplementationOnce(async () => {
      // El UPDATE de `propuesto` llega tarde: otra transacción ya lo confirmó.
      const row = storedRow(matchId);
      if (row) row.status = 'confirmado';
      return { count: 0 };
    });
    jest.spyOn(mockPrisma.match, 'updateMany').mockImplementation(original);

    const res = await del(actors.proposer, matchId);

    expect(res.status).toBe(204);
    expect(__storedMatchById(matchId)).toMatchObject({ status: 'cancelado', lateCancellation: true });
  });

  it('count=0 y la relectura no explica el motivo → 409 fail-closed', async () => {
    const matchId = confirmedIn(3 * DAY);
    jest.spyOn(mockPrisma.match, 'updateMany').mockResolvedValue({ count: 0 });

    const res = await del(actors.proposer, matchId);

    expect(res.status).toBe(409);
    expect(res.body.message).toBe(NOT_CANCELLABLE);
  });

  it('count=0 porque otro canceló en paralelo → 204 idempotente', async () => {
    const matchId = confirmedIn(3 * DAY);
    jest.spyOn(mockPrisma.match, 'updateMany').mockImplementation(async () => {
      const row = storedRow(matchId);
      if (row) row.status = 'cancelado';
      return { count: 0 };
    });

    expect((await del(actors.rivalCaptain, matchId)).status).toBe(204);
  });

  it('AC-08: un cancelado legado (sin registro: owner antes de SCRUM-19 o archivar equipo) → cancellation=null', async () => {
    const matchId = seedSidedMatch(scenario, actors.proposer.id, { status: 'cancelado' }).id;
    const legacy = seedLegacyMatch(scenario, actors.proposer.id, { status: 'cancelado' }).id;

    expect((await detail(actors.proposer, matchId)).body.data.cancellation).toBeNull();
    expect((await detail(actors.proposer, legacy)).body.data.cancellation).toBeNull();
  });

  it('los no cancelados tienen cancellation=null y MatchSummary no expone cancellation', async () => {
    const matchId = confirmedIn(3 * DAY);
    expect((await detail(actors.proposer, matchId)).body.data.cancellation).toBeNull();
    await del(actors.proposer, matchId);

    const list = await request(app).get('/api/matches').set('Authorization', bearer(actors.proposer));
    expect(list.status).toBe(200);
    expect(list.body.data.matches[0]).not.toHaveProperty('cancellation');
    expect(JSON.stringify(list.body)).not.toContain('cancelledById');
  });

  it('el detalle no expone el id del usuario que canceló', async () => {
    const matchId = confirmedIn(3 * DAY);
    await del(actors.rivalCaptain, matchId);

    const body = JSON.stringify((await detail(actors.proposer, matchId)).body);
    expect(body).not.toContain('cancelledById');
    expect(body).not.toContain(actors.rivalCaptain.id);
  });

  describe('AC-07: matriz de permisos (DELETE y viewer.canCancel)', () => {
    type Actor = 'owner' | 'rivalCaptain' | 'proposerPlayer' | 'rivalPlayer';
    const STATUSES = ['propuesto', 'confirmado', 'cancelado', 'rechazado'] as const;
    // [estado] → [antes del inicio, desde el inicio]: código y mensaje de error.
    const MATRIX: Record<Actor, Record<(typeof STATUSES)[number], [number, string | null][]>> = {
      owner: {
        propuesto: [[204, null], [409, STARTED]],
        confirmado: [[204, null], [409, STARTED]],
        cancelado: [[204, null], [204, null]],
        rechazado: [[409, NOT_CANCELLABLE], [409, NOT_CANCELLABLE]],
      },
      rivalCaptain: {
        propuesto: [[403, RIVAL_PROPOSED], [403, RIVAL_PROPOSED]],
        confirmado: [[204, null], [409, STARTED]],
        cancelado: [[204, null], [204, null]],
        rechazado: [[409, NOT_CANCELLABLE], [409, NOT_CANCELLABLE]],
      },
      proposerPlayer: {
        propuesto: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
        confirmado: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
        cancelado: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
        rechazado: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
      },
      rivalPlayer: {
        propuesto: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
        confirmado: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
        cancelado: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
        rechazado: [[403, CAPTAINS_ONLY], [403, CAPTAINS_ONLY]],
      },
    };
    const cases = (Object.keys(MATRIX) as Actor[]).flatMap((actor) =>
      STATUSES.flatMap((status) =>
        [false, true].map((started) => ({ actor, status, started, expected: MATRIX[actor][status][started ? 1 : 0] })),
      ),
    );

    it.each(cases)('$actor · $status · empezado=$started', async ({ actor, status, started, expected }) => {
      const userByActor: Record<Actor, TestUser> = {
        owner: actors.proposer,
        rivalCaptain: actors.rivalCaptain,
        proposerPlayer: actors.proposerPlayer,
        rivalPlayer: actors.rivalPlayer,
      };
      const user = userByActor[actor];
      const startAt = new Date(NOW.getTime() + (started ? -HOUR : 3 * DAY));
      const matchId = seedSidedMatch(scenario, actors.proposer.id, { status, startAt }).id;
      const [code, message] = expected;

      const view = await detail(user, matchId);
      expect(view.body.data.viewer.canCancel).toBe(code === 204 && status !== 'cancelado');

      const res = await del(user, matchId);
      expect(res.status).toBe(code);
      if (message) {
        expect(res.body).toEqual({ status: 'error', message });
        expect(__storedMatchById(matchId)?.status).toBe(status);
      } else {
        expect(__storedMatchById(matchId)?.status).toBe('cancelado');
      }
    });
  });
});
