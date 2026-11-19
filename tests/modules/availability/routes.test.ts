import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import {
  __lockTimeoutSets,
  __rawLockLog,
  __resetMockPrisma,
  __seedTeam,
  __seedTeamMember,
  __storedTeamMembers,
  __storedUsers,
  __transactionOptions,
} from '../../helpers/prismaMock';
import { TX_OPTIONS } from '../../../src/config/transactions';
import {
  readTeamAvailability,
  readUserAvailability,
  replaceUserAvailability,
  type TeamMemberAvailabilityRecord,
} from '../../../src/modules/availability/repository';
import { AVAILABILITY_WRITE_RATE_LIMIT } from '../../../src/modules/availability/routes';
import { allCells, type AvailabilityCell } from '../../../src/modules/availability/rules';
import { DAY_ERROR, DUPLICATE_ERROR, SLOTS_MAX_ERROR, UNKNOWN_FIELD_ERROR } from '../../../src/modules/availability/validation';
import { POSTS_RATE_LIMIT_MESSAGE } from '../../../src/modules/posts/routes';
import { clock } from '../../../src/utils/clock';
import { UNKNOWN_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

/**
 * SCRUM-224 · Rutas de disponibilidad (unit, mock de Prisma). El acceso a datos
 * vive aislado en availability/repository y acá se reemplaza por uno en memoria
 * (el mock de Prisma es fail-closed con `$queryRaw` desconocido); la SQL real, el
 * rollback y la concurrencia se prueban en tests/integration/availability*.int.test.ts.
 */
jest.mock('../../../src/modules/availability/repository', () => {
  const actual = jest.requireActual('../../../src/modules/availability/repository');
  return { ...actual, readUserAvailability: jest.fn(), replaceUserAvailability: jest.fn(), readTeamAvailability: jest.fn() };
});

const readUserMock = readUserAvailability as jest.MockedFunction<typeof readUserAvailability>;
const replaceMock = replaceUserAvailability as jest.MockedFunction<typeof replaceUserAvailability>;
const readTeamMock = readTeamAvailability as jest.MockedFunction<typeof readTeamAvailability>;

interface Saved {
  updatedAt: Date;
  slots: AvailabilityCell[];
}

interface SlotView {
  day: number;
  slot: string;
  count: number;
  members: { userId: string; name: string }[] | null;
}

const NOW = new Date('2026-11-18T15:00:00.000Z');
const MORNINGS: AvailabilityCell[] = [
  { day: 1, slot: 'manana' },
  { day: 2, slot: 'manana' },
];
const WEEKEND: AvailabilityCell[] = [
  { day: 6, slot: 'tarde' },
  { day: 7, slot: 'noche' },
];

describe('disponibilidad del jugador — rutas (SCRUM-224)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let silent: TestUser;
  let outsider: TestUser;
  let saved: Map<string, Saved>;
  /** Estado de locks visto por el repositorio en el momento de escribir. */
  let lockLogAtWrite: string[][];

  /** Miembros del equipo según el mock de Prisma + lo guardado en memoria (como la SQL real, con `email` de más para probar el allowlist). */
  function teamRecords(teamId: string): TeamMemberAvailabilityRecord[] {
    return __storedTeamMembers()
      .filter((member) => member.teamId === teamId)
      .sort((a, b) => a.joinedAt.getTime() - b.joinedAt.getTime() || (a.userId < b.userId ? -1 : 1))
      .map((member) => {
        const user = __storedUsers().find((candidate) => candidate.id === member.userId);
        return {
          userId: member.userId,
          role: member.role,
          name: user?.nombre ?? '',
          answered: saved.has(member.userId),
          slots: saved.get(member.userId)?.slots ?? [],
          email: user?.email,
        } as TeamMemberAvailabilityRecord;
      });
  }

  beforeEach(async () => {
    __resetMockPrisma();
    jest.restoreAllMocks();
    saved = new Map();
    lockLogAtWrite = [];
    readUserMock.mockReset();
    replaceMock.mockReset();
    readTeamMock.mockReset();
    readUserMock.mockImplementation(async (userId) => {
      if (!__storedUsers().some((user) => user.id === userId)) {
        return null;
      }
      const mine = saved.get(userId);
      // Al revés a propósito: la SQL no garantiza orden, la respuesta sí.
      return mine ? { updatedAt: mine.updatedAt, slots: [...mine.slots].reverse() } : { updatedAt: null, slots: [] };
    });
    replaceMock.mockImplementation(async (_tx, userId, slots, updatedAt) => {
      lockLogAtWrite.push([...__rawLockLog()]);
      saved.set(userId, { updatedAt, slots: slots.map((cell) => ({ ...cell })) });
    });
    readTeamMock.mockImplementation(async (teamId) => teamRecords(teamId));
    jest.spyOn(clock, 'now').mockReturnValue(NOW);

    app = createTestApp();
    captain = await seedUser('capitana@fenix.app', 'Carla Capitana');
    player = await seedUser('jugador@fenix.app', 'Pedro Jugador');
    silent = await seedUser('callado@fenix.app', 'Nico Callado');
    outsider = await seedUser('ajena@fenix.app', 'Ana Ajena');
    __seedTeam({ id: 'team-1', name: 'Halcones', sport: 'futbol' });
    __seedTeamMember({ teamId: 'team-1', userId: captain.id, role: 'capitan', joinedAt: new Date('2026-11-01T10:00:00.000Z') });
    __seedTeamMember({ teamId: 'team-1', userId: player.id, role: 'jugador', joinedAt: new Date('2026-11-02T10:00:00.000Z') });
    __seedTeamMember({ teamId: 'team-1', userId: silent.id, role: 'jugador', joinedAt: new Date('2026-11-03T10:00:00.000Z') });
  });

  const getMine = (user: { id: string; email: string }): request.Test =>
    request(app).get('/api/users/me/availability').set('Authorization', bearer(user));
  const putMine = (user: { id: string; email: string }, body: unknown): request.Test =>
    request(app)
      .put('/api/users/me/availability')
      .set('Authorization', bearer(user))
      .send(body as object);
  const getSummary = (user: { id: string; email: string }, teamId = 'team-1'): request.Test =>
    request(app).get(`/api/teams/${teamId}/availability`).set('Authorization', bearer(user));

  describe('autenticación', () => {
    it('sin token → 401 en las tres rutas, sin tocar los datos', async () => {
      const responses = await Promise.all([
        request(app).get('/api/users/me/availability'),
        request(app).put('/api/users/me/availability').send({ slots: MORNINGS }),
        request(app).get('/api/teams/team-1/availability'),
      ]);
      expect(responses.map((res) => res.status)).toEqual([401, 401, 401]);
      expect(readUserMock).not.toHaveBeenCalled();
      expect(replaceMock).not.toHaveBeenCalled();
      expect(readTeamMock).not.toHaveBeenCalled();
    });

    it('token inválido → 401', async () => {
      const res = await request(app).get('/api/users/me/availability').set('Authorization', 'Bearer no-es-un-jwt');
      expect(res.status).toBe(401);
    });

    it('token válido de una cuenta que ya no existe → el mismo 401 (GET y PUT), sin escribir', async () => {
      const ghost = { id: 'mock-user-999', email: 'ghost@fenix.app' };
      const get = await getMine(ghost);
      const put = await putMine(ghost, { slots: MORNINGS });
      expect([get.status, put.status]).toEqual([401, 401]);
      expect(get.body).toEqual({ status: 'error', message: 'Sesión inválida o expirada' });
      expect(put.body).toEqual(get.body);
      expect(replaceMock).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/users/me/availability', () => {
    it('nunca la guardó → 200 { slots: [], updatedAt: null }', async () => {
      const res = await getMine(player);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { slots: [], updatedAt: null } });
      expect(readUserMock).toHaveBeenCalledWith(player.id);
    });

    it('devuelve SOLO la mía, ordenada, con updatedAt en ISO', async () => {
      saved.set(player.id, { updatedAt: new Date('2026-11-17T01:02:03.004Z'), slots: [...WEEKEND].reverse() });
      saved.set(captain.id, { updatedAt: NOW, slots: MORNINGS });

      const res = await getMine(player);

      expect(res.body.data).toEqual({ slots: WEEKEND, updatedAt: '2026-11-17T01:02:03.004Z' });
      expect(readUserMock).toHaveBeenCalledTimes(1);
      expect(readUserMock).toHaveBeenCalledWith(player.id);
    });

    it('no acepta query string: `?userId=` de otra persona → 400, no lee nada', async () => {
      const res = await request(app)
        .get(`/api/users/me/availability?userId=${captain.id}`)
        .set('Authorization', bearer(player));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Parámetros de disponibilidad inválidos',
        errors: [{ field: 'userId', message: UNKNOWN_QUERY_PARAM_ERROR }],
      });
      expect(readUserMock).not.toHaveBeenCalled();
    });
  });

  describe('PUT /api/users/me/availability', () => {
    it('guarda y responde el mismo shape que el GET, con las casillas ordenadas y la hora del guardado', async () => {
      const res = await putMine(player, {
        slots: [
          { day: 7, slot: 'noche' },
          { day: 6, slot: 'tarde' },
        ],
      });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { slots: WEEKEND, updatedAt: NOW.toISOString() } });
      expect(replaceMock).toHaveBeenCalledTimes(1);
      const [, userId, slots, updatedAt] = replaceMock.mock.calls[0];
      expect(userId).toBe(player.id);
      expect(slots).toEqual(WEEKEND);
      expect(updatedAt).toEqual(NOW);
      expect((await getMine(player)).body.data).toEqual(res.body.data);
    });

    it('corre en UNA transacción con TX_OPTIONS y lock_timeout, y escribe DESPUÉS de tomar el lock de la fila del usuario', async () => {
      await putMine(player, { slots: MORNINGS });

      expect(__transactionOptions()).toEqual([TX_OPTIONS]);
      expect(__lockTimeoutSets()).toBe(1);
      expect(__rawLockLog()).toEqual(['user:update']);
      expect(lockLogAtWrite).toEqual([['user:update']]);
    });

    it('el usuario sale del token: no hay forma de escribir la disponibilidad de otra persona', async () => {
      await putMine(player, { slots: MORNINGS });
      expect(replaceMock.mock.calls.map((call) => call[1])).toEqual([player.id]);
      expect(saved.has(captain.id)).toBe(false);

      const sneaky = await putMine(player, { slots: MORNINGS, userId: captain.id });
      expect(sneaky.status).toBe(400);
      expect(sneaky.body.errors).toEqual([{ field: 'userId', message: UNKNOWN_FIELD_ERROR }]);
      expect(saved.has(captain.id)).toBe(false);
    });

    it('REEMPLAZA (no suma) y es idempotente', async () => {
      await putMine(player, { slots: MORNINGS });
      const first = await putMine(player, { slots: WEEKEND });
      const second = await putMine(player, { slots: WEEKEND });

      expect(first.body.data.slots).toEqual(WEEKEND);
      expect(second.body).toEqual(first.body);
      expect(saved.get(player.id)?.slots).toEqual(WEEKEND);
    });

    it('`slots: []` es válido y deja registrado que respondió (updatedAt con fecha)', async () => {
      const res = await putMine(player, { slots: [] });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ slots: [], updatedAt: NOW.toISOString() });
      expect(saved.get(player.id)).toEqual({ updatedAt: NOW, slots: [] });
      expect((await getSummary(captain)).body.data.membersAnswered).toBe(1);
    });

    it('acepta las 21 casillas', async () => {
      const res = await putMine(player, { slots: [...allCells()].reverse() });
      expect(res.status).toBe(200);
      expect(res.body.data.slots).toEqual(allCells());
    });

    it.each([
      ['día inválido', { slots: [{ day: 8, slot: 'manana' }] }, [{ field: 'slots[0].day', message: DAY_ERROR }]],
      [
        'casilla repetida',
        {
          slots: [
            { day: 1, slot: 'manana' },
            { day: 1, slot: 'manana' },
          ],
        },
        [{ field: 'slots[1]', message: DUPLICATE_ERROR }],
      ],
      ['más de 21', { slots: [...allCells(), { day: 1, slot: 'manana' }] }, [{ field: 'slots', message: SLOTS_MAX_ERROR }]],
      ['clave extra', { slots: [], extra: true }, [{ field: 'extra', message: UNKNOWN_FIELD_ERROR }]],
    ])('inválido (%s) → 400 con el envelope de validación, sin abrir transacción ni escribir', async (_name, body, errors) => {
      const res = await putMine(player, body);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ status: 'error', message: 'Datos de disponibilidad inválidos', errors });
      expect(replaceMock).not.toHaveBeenCalled();
      expect(__transactionOptions()).toEqual([]);
    });

    it('sin body o con un body que no es JSON de objeto → 400', async () => {
      const empty = await request(app).put('/api/users/me/availability').set('Authorization', bearer(player));
      expect(empty.status).toBe(400);
      const malformed = await request(app)
        .put('/api/users/me/availability')
        .set('Authorization', bearer(player))
        .set('Content-Type', 'application/json')
        .send('{"slots": [');
      expect(malformed.status).toBe(400);
      expect(replaceMock).not.toHaveBeenCalled();
    });

    it('no acepta query string → 400 sin escribir', async () => {
      const res = await request(app)
        .put('/api/users/me/availability?merge=true')
        .set('Authorization', bearer(player))
        .send({ slots: MORNINGS });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'merge', message: UNKNOWN_QUERY_PARAM_ERROR }]);
      expect(replaceMock).not.toHaveBeenCalled();
    });

    it(`rate limit: ${AVAILABILITY_WRITE_RATE_LIMIT}/min por usuario; el siguiente → 429 con el mensaje del Muro y sin escribir`, async () => {
      for (let i = 0; i < AVAILABILITY_WRITE_RATE_LIMIT; i += 1) {
        expect((await putMine(player, { slots: MORNINGS })).status).toBe(200);
      }
      const blocked = await putMine(player, { slots: WEEKEND });

      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({ status: 'error', message: POSTS_RATE_LIMIT_MESSAGE });
      expect(replaceMock).toHaveBeenCalledTimes(AVAILABILITY_WRITE_RATE_LIMIT);
      expect(saved.get(player.id)?.slots).toEqual(MORNINGS);
    });

    it('rate limit: es por USUARIO (otra persona no queda bloqueada) y no alcanza a los GET ni a otras rutas de /api/users', async () => {
      for (let i = 0; i < AVAILABILITY_WRITE_RATE_LIMIT; i += 1) {
        await putMine(player, { slots: [] });
      }
      expect((await putMine(player, { slots: [] })).status).toBe(429);

      expect((await putMine(captain, { slots: MORNINGS })).status).toBe(200);
      expect((await getMine(player)).status).toBe(200);
      expect((await getSummary(player)).status).toBe(200);
      expect((await request(app).get('/api/users/me').set('Authorization', bearer(player))).status).toBe(200);
    });

    it('rate limit: los intentos inválidos también cuentan (va antes de validar) y los anónimos no', async () => {
      for (let i = 0; i < AVAILABILITY_WRITE_RATE_LIMIT; i += 1) {
        await request(app).put('/api/users/me/availability').send({ slots: [] }); // 401, no cuenta para nadie
      }
      for (let i = 0; i < AVAILABILITY_WRITE_RATE_LIMIT; i += 1) {
        expect((await putMine(player, { slots: 'x' })).status).toBe(400);
      }
      expect((await putMine(player, { slots: MORNINGS })).status).toBe(429);
    });
  });

  describe('GET /api/teams/:teamId/availability', () => {
    beforeEach(() => {
      saved.set(captain.id, {
        updatedAt: NOW,
        slots: [
          { day: 1, slot: 'manana' },
          { day: 6, slot: 'tarde' },
        ],
      });
      saved.set(player.id, { updatedAt: NOW, slots: WEEKEND });
    });

    function cell(slots: SlotView[], day: number, slot: string): SlotView | undefined {
      return slots.find((candidate) => candidate.day === day && candidate.slot === slot);
    }

    it('capitán: totales, 21 casillas en orden y quiénes pueden (solo userId y name, en orden de ingreso)', async () => {
      const res = await getSummary(captain);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      const data = res.body.data as { membersTotal: number; membersAnswered: number; slots: SlotView[] };
      expect(data.membersTotal).toBe(3);
      expect(data.membersAnswered).toBe(2);
      expect(data.slots.map((entry) => ({ day: entry.day, slot: entry.slot }))).toEqual(allCells());
      expect(cell(data.slots, 6, 'tarde')).toEqual({
        day: 6,
        slot: 'tarde',
        count: 2,
        members: [
          { userId: captain.id, name: 'Carla Capitana' },
          { userId: player.id, name: 'Pedro Jugador' },
        ],
      });
      expect(cell(data.slots, 1, 'manana')?.members).toEqual([{ userId: captain.id, name: 'Carla Capitana' }]);
      expect(cell(data.slots, 3, 'noche')).toEqual({ day: 3, slot: 'noche', count: 0, members: [] });
      expect(readTeamMock).toHaveBeenCalledWith('team-1');
    });

    it('jugador: mismos conteos, `members: null` en las 21 y ningún nombre ni id de compañeros', async () => {
      const asCaptain = (await getSummary(captain)).body.data as { slots: SlotView[] };

      const res = await getSummary(player);

      expect(res.status).toBe(200);
      const data = res.body.data as { membersTotal: number; membersAnswered: number; slots: SlotView[] };
      expect(data.membersTotal).toBe(3);
      expect(data.membersAnswered).toBe(2);
      expect(data.slots).toHaveLength(21);
      expect(data.slots.every((entry) => entry.members === null)).toBe(true);
      expect(data.slots.map((entry) => entry.count)).toEqual(asCaptain.slots.map((entry) => entry.count));
      const text = JSON.stringify(res.body);
      for (const person of [captain, player, silent]) {
        expect(text).not.toContain(person.id);
        expect(text).not.toContain(person.nombre);
      }
    });

    it('nunca sale un correo ni el rol, aunque la capa de datos los trajera', async () => {
      for (const viewer of [captain, player]) {
        const text = JSON.stringify((await getSummary(viewer)).body);
        expect(text).not.toContain('@');
        expect(text).not.toContain('email');
        expect(text).not.toContain('capitan');
      }
    });

    it('quien no es miembro → el MISMO 404 que GET /api/teams/:teamId, y no se lee la disponibilidad de nadie', async () => {
      const res = await getSummary(outsider);
      const detail = await request(app).get('/api/teams/team-1').set('Authorization', bearer(outsider));

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
      expect(detail.status).toBe(404);
      expect(detail.body).toEqual(res.body);
      expect(readTeamMock).not.toHaveBeenCalled();
    });

    it('equipo inexistente → el mismo 404 (para cualquiera)', async () => {
      const asOutsider = await getSummary(outsider, 'no-existe');
      const asCaptain = await getSummary(captain, 'no-existe');
      expect([asOutsider.status, asCaptain.status]).toEqual([404, 404]);
      expect(asOutsider.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
      expect(asCaptain.body).toEqual(asOutsider.body);
      expect(readTeamMock).not.toHaveBeenCalled();
    });

    it('id de equipo con forma inválida → 400 como /api/teams/:teamId', async () => {
      const res = await getSummary(captain, 'id%20malo');
      const detail = await request(app).get('/api/teams/id%20malo').set('Authorization', bearer(captain));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ status: 'error', message: 'El id del equipo es inválido' });
      expect(detail.body).toEqual(res.body);
    });

    it('no acepta query string → 400', async () => {
      const res = await request(app).get('/api/teams/team-1/availability?members=all').set('Authorization', bearer(player));
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'members', message: UNKNOWN_QUERY_PARAM_ERROR }]);
      expect(readTeamMock).not.toHaveBeenCalled();
    });

    it('si lo quitaron del equipo entre el pre-chequeo y la lectura (no figura en el snapshot) → 404, sin datos', async () => {
      readTeamMock.mockImplementationOnce(async (teamId) => teamRecords(teamId).filter((member) => member.userId !== player.id));

      const res = await getSummary(player);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    });

    it('el rol que decide es el del snapshot: un capitán degradado en el medio NO ve nombres', async () => {
      readTeamMock.mockImplementationOnce(async (teamId) =>
        teamRecords(teamId).map((member) => ({
          ...member,
          role: member.userId === captain.id ? 'jugador' : member.userId === player.id ? 'capitan' : member.role,
        })),
      );

      const res = await getSummary(captain);

      expect(res.status).toBe(200);
      expect((res.body.data.slots as SlotView[]).every((entry) => entry.members === null)).toBe(true);
    });

    it('quien ya no es miembro no aparece ni cuenta', async () => {
      const exTeam = __seedTeam({ id: 'team-2', name: 'Otros', sport: 'futbol' });
      __seedTeamMember({ teamId: exTeam.id, userId: outsider.id, role: 'capitan' });
      saved.set(outsider.id, { updatedAt: NOW, slots: allCells() });

      const mine = (await getSummary(captain)).body.data as { membersTotal: number; slots: SlotView[] };

      expect(mine.membersTotal).toBe(3);
      expect(JSON.stringify(mine)).not.toContain(outsider.id);
      expect(cell(mine.slots, 4, 'noche')?.count).toBe(0);
      const theirs = (await getSummary(outsider, 'team-2')).body.data as { membersTotal: number; slots: SlotView[] };
      expect(theirs.membersTotal).toBe(1);
      expect(theirs.slots.every((entry) => entry.count === 1)).toBe(true);
    });

    it('equipo archivado: mismo status que GET /api/teams/:teamId para un miembro y para un ajeno', async () => {
      __seedTeam({ id: 'team-old', name: 'Archivado', sport: 'futbol', archived: true });
      __seedTeamMember({ teamId: 'team-old', userId: captain.id, role: 'capitan' });

      for (const viewer of [captain, outsider]) {
        const detail = await request(app).get('/api/teams/team-old').set('Authorization', bearer(viewer));
        const summary = await getSummary(viewer, 'team-old');
        expect(summary.status).toBe(detail.status);
      }
      expect((await getSummary(captain, 'team-old')).status).toBe(200);
    });
  });

  describe('privacidad transversal', () => {
    it('las tres rutas responden `Cache-Control: no-store` (también en errores) y no lo agregan a rutas vecinas', async () => {
      const responses = await Promise.all([
        getMine(player),
        putMine(player, { slots: MORNINGS }),
        getSummary(player),
        getSummary(outsider),
        request(app).get('/api/users/me/availability'),
      ]);
      expect(responses.map((res) => res.headers['cache-control'])).toEqual(Array(5).fill('no-store'));

      const me = await request(app).get('/api/users/me').set('Authorization', bearer(player));
      const team = await request(app).get('/api/teams/team-1').set('Authorization', bearer(player));
      expect(me.headers['cache-control']).toBeUndefined();
      expect(team.headers['cache-control']).toBeUndefined();
    });

    it('no escribe nada en la consola (ni en éxitos ni en errores)', async () => {
      const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) =>
        jest.spyOn(console, method).mockImplementation(() => undefined),
      );

      await putMine(player, { slots: MORNINGS });
      await getMine(player);
      await getSummary(captain);
      await getSummary(outsider);
      await putMine(player, { slots: [{ day: 9, slot: 'manana' }] });
      await request(app).get('/api/users/me/availability');

      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    });

    it('un error de validación no devuelve los valores enviados', async () => {
      const res = await putMine(player, { slots: [{ day: 'LUNES-SECRETO', slot: 'FRANJA-SECRETA' }] });
      expect(res.status).toBe(400);
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('LUNES-SECRETO');
      expect(text).not.toContain('FRANJA-SECRETA');
    });

    it('las rutas vecinas siguen andando: GET /api/users/me y GET /api/teams/:teamId', async () => {
      const me = await request(app).get('/api/users/me').set('Authorization', bearer(player));
      const team = await request(app).get('/api/teams/team-1').set('Authorization', bearer(player));
      expect(me.status).toBe(200);
      expect(me.body.data.user.id).toBe(player.id);
      expect(JSON.stringify(me.body)).not.toContain('availability');
      expect(team.status).toBe(200);
      expect(JSON.stringify(team.body)).not.toContain('availability');
    });
  });
});
