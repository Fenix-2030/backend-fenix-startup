import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __rawLockLog, __resetMockPrisma, __seedTeam, __seedTeamMember } from '../../helpers/prismaMock';
import {
  readMemberIds,
  readTeamFormation,
  upsertTeamFormation,
  type TeamFormationRecord,
} from '../../../src/modules/formation/repository';
import {
  FORMATION_ARCHIVED_MESSAGE,
  FORMATION_NOT_A_MEMBER_MESSAGE,
  FORMATION_NOT_CAPTAIN_MESSAGE,
} from '../../../src/modules/formation/service';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-203 · Rutas de la formación (unit, mock de Prisma). El repositorio se
 * reemplaza por uno en memoria; la SQL real vive en tests/integration/formation.int.test.ts.
 */
jest.mock('../../../src/modules/formation/repository', () => {
  const actual = jest.requireActual('../../../src/modules/formation/repository');
  return { ...actual, readTeamFormation: jest.fn(), readMemberIds: jest.fn(), upsertTeamFormation: jest.fn() };
});

const readMock = readTeamFormation as jest.MockedFunction<typeof readTeamFormation>;
const membersMock = readMemberIds as jest.MockedFunction<typeof readMemberIds>;
const upsertMock = upsertTeamFormation as jest.MockedFunction<typeof upsertTeamFormation>;

const NOW = new Date('2026-11-20T21:00:00.000Z');

function body(userIds: (string | null)[] = []): Record<string, unknown> {
  const xs = [6, 25, 25, 60, 60];
  return {
    format: 'f5',
    base: '2-2',
    slots: xs.map((x, i) => ({ x, y: i === 0 ? 50 : i % 2 ? 30 : 70, userId: userIds[i] ?? null })),
  };
}

describe('pizarra táctica — rutas (SCRUM-203)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;
  let teamId: string;
  let archivedId: string;
  let stored: Map<string, TeamFormationRecord['formation']>;

  beforeEach(async () => {
    __resetMockPrisma();
    jest.clearAllMocks();
    jest.spyOn(clock, 'now').mockReturnValue(NOW);
    app = createTestApp();
    captain = await seedUser('cap@test.cl', 'Capi Tán');
    player = await seedUser('jug@test.cl', 'Ju Gador');
    outsider = await seedUser('out@test.cl', 'Fue Ra');
    teamId = __seedTeam({ name: 'Halcones', sport: 'futbol', format: 'f5' }).id;
    archivedId = __seedTeam({ name: 'Viejos', sport: 'futbol', archived: true }).id;
    for (const id of [teamId, archivedId]) {
      __seedTeamMember({ teamId: id, userId: captain.id, role: 'capitan' });
      __seedTeamMember({ teamId: id, userId: player.id });
    }
    stored = new Map();
    readMock.mockImplementation(async (id) => {
      if (id !== teamId && id !== archivedId) return null;
      return { formation: stored.get(id) ?? null, memberIds: [captain.id, player.id] };
    });
    membersMock.mockResolvedValue([captain.id, player.id]);
    upsertMock.mockImplementation(async (_tx, id, input, updatedAt) => {
      stored.set(id, { ...input, updatedAt });
    });
  });

  afterEach(() => jest.restoreAllMocks());

  it('GET sin formación guardada → data null', async () => {
    const res = await request(app).get(`/api/teams/${teamId}/formation`).set('Authorization', bearer(player));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({ status: 'success', data: null });
  });

  it('PUT del capitán guarda y el GET de un jugador la lee igual', async () => {
    const put = await request(app)
      .put(`/api/teams/${teamId}/formation`)
      .set('Authorization', bearer(captain))
      .send(body([captain.id, player.id]));
    expect(put.status).toBe(200);
    expect(put.body.data).toEqual({
      format: 'f5',
      base: '2-2',
      slots: [
        { index: 0, pos: 'ARQ', x: 6, y: 50, userId: captain.id },
        { index: 1, pos: 'DEF', x: 25, y: 30, userId: player.id },
        { index: 2, pos: 'DEF', x: 25, y: 70, userId: null },
        { index: 3, pos: 'DEL', x: 60, y: 30, userId: null },
        { index: 4, pos: 'DEL', x: 60, y: 70, userId: null },
      ],
      updatedAt: NOW.toISOString(),
    });
    // Orden de locks: Team (share) antes que la capitanía.
    const kinds = __rawLockLog();
    expect(kinds.indexOf('team:share')).toBeLessThan(kinds.indexOf('member:share'));

    const get = await request(app).get(`/api/teams/${teamId}/formation`).set('Authorization', bearer(player));
    expect(get.body.data).toEqual(put.body.data);
  });

  it('PUT de un jugador → 403 y no escribe', async () => {
    const res = await request(app).put(`/api/teams/${teamId}/formation`).set('Authorization', bearer(player)).send(body());
    expect(res.status).toBe(403);
    expect(res.body.message).toBe(FORMATION_NOT_CAPTAIN_MESSAGE);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('no miembro → 404 en GET y PUT (sin leak de existencia)', async () => {
    const get = await request(app).get(`/api/teams/${teamId}/formation`).set('Authorization', bearer(outsider));
    const put = await request(app).put(`/api/teams/${teamId}/formation`).set('Authorization', bearer(outsider)).send(body());
    const missing = await request(app).put('/api/teams/nope/formation').set('Authorization', bearer(captain)).send(body());
    expect([get.status, put.status, missing.status]).toEqual([404, 404, 404]);
    expect(get.body.message).toBe(missing.body.message);
  });

  it('equipo archivado: se lee, pero guardar → 409', async () => {
    const get = await request(app).get(`/api/teams/${archivedId}/formation`).set('Authorization', bearer(player));
    expect(get.status).toBe(200);
    const put = await request(app).put(`/api/teams/${archivedId}/formation`).set('Authorization', bearer(captain)).send(body());
    expect(put.status).toBe(409);
    expect(put.body.message).toBe(FORMATION_ARCHIVED_MESSAGE);
  });

  it('ubicar a alguien que no es miembro → 422 y no escribe', async () => {
    const res = await request(app)
      .put(`/api/teams/${teamId}/formation`)
      .set('Authorization', bearer(captain))
      .send(body([captain.id, outsider.id]));
    expect(res.status).toBe(422);
    expect(res.body.message).toBe(FORMATION_NOT_A_MEMBER_MESSAGE);
    expect(res.body.errors).toEqual([{ field: 'slots[1].userId', message: FORMATION_NOT_A_MEMBER_MESSAGE }]);
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('body inválido → 400; query string → 400; sin token → 401', async () => {
    const bad = await request(app)
      .put(`/api/teams/${teamId}/formation`)
      .set('Authorization', bearer(captain))
      .send({ ...body(), base: '4-4-2' });
    const query = await request(app).get(`/api/teams/${teamId}/formation?x=1`).set('Authorization', bearer(captain));
    const anon = await request(app).get(`/api/teams/${teamId}/formation`);
    expect([bad.status, query.status, anon.status]).toEqual([400, 400, 401]);
  });
});
