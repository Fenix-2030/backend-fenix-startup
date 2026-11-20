import request from 'supertest';
import {
  addMemberViaApi,
  bearer,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import {
  __lockTimeoutSets,
  __rawLockLog,
  __resetMockPrisma,
  __seedTeam,
  __seedTeamMember,
  __storedTeams,
  __transactionOptions,
} from '../../helpers/prismaMock';
import { TX_OPTIONS } from '../../../src/config/transactions';
import { FORMAT_ERROR, FORMAT_SPORT_ERROR } from '../../../src/modules/teams/validation';

/**
 * SCRUM-220 (contrato de gestión deportiva §1) · formato del equipo en la capa
 * HTTP, con Prisma simulado. El CHECK de la base, los locks reales y la carrera
 * "cambiar deporte" vs "poner formato" se prueban contra PostgreSQL en
 * tests/integration/teams.format.int.test.ts.
 */
describe('Formato del equipo (SCRUM-220)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
    outsider = await seedUser('ajeno@fenix.app', 'Usuario Ajeno');
  });

  function post(body: Record<string, unknown>, user: TestUser = captain): request.Test {
    return request(app).post('/api/teams').set('Authorization', bearer(user)).send(body);
  }

  function patch(teamId: string, body: Record<string, unknown>, user: TestUser = captain): request.Test {
    return request(app).patch(`/api/teams/${teamId}`).set('Authorization', bearer(user)).send(body);
  }

  function detail(teamId: string, user: TestUser = captain): request.Test {
    return request(app).get(`/api/teams/${teamId}`).set('Authorization', bearer(user));
  }

  /** Equipo de `captain` con `player` como jugador; devuelve su id. */
  async function createTeam(body: Record<string, unknown>): Promise<string> {
    const res = await post(body);
    expect(res.status).toBe(201);
    const teamId = res.body.data.id as string;
    await addMemberViaApi(app, captain, teamId, player.email);
    return teamId;
  }

  function storedFormat(teamId: string): string | null | undefined {
    return __storedTeams().find((team) => team.id === teamId)?.format;
  }

  describe('AC2 · POST /api/teams', () => {
    it.each(['f5', 'f7', 'f11'])('fútbol con format=%s → 201 y el detalle lo devuelve', async (format) => {
      const res = await post({ name: `Equipo ${format}`, sport: 'futbol', format });
      expect(res.status).toBe(201);
      expect(res.body.data.sport).toBe('futbol');
      expect(res.body.data.format).toBe(format);
      expect(storedFormat(res.body.data.id)).toBe(format);
    });

    it('sin `format` (cliente actual) o con `format: null` → 201 con format null', async () => {
      const absent = await post({ name: 'Sin formato', sport: 'futbol' });
      const explicit = await post({ name: 'Formato nulo', sport: 'futbol', format: null });
      for (const res of [absent, explicit]) {
        expect(res.status).toBe(201);
        expect(res.body.data.format).toBeNull();
      }
    });

    it.each(['basquetbol', 'otro'])('sport=%s con formato → 400 en el campo `format` y no se crea nada', async (sport) => {
      const res = await post({ name: 'No es fútbol', sport, format: 'f7' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Datos de equipo inválidos',
        errors: [{ field: 'format', message: FORMAT_SPORT_ERROR }],
      });
      expect(__storedTeams()).toHaveLength(0);
    });

    it.each(['basquetbol', 'otro'])('sport=%s sin formato o con null → 201 con format null', async (sport) => {
      const absent = await post({ name: `A ${sport}`, sport });
      const explicit = await post({ name: `B ${sport}`, sport, format: null });
      for (const res of [absent, explicit]) {
        expect(res.status).toBe(201);
        expect(res.body.data.format).toBeNull();
      }
    });

    it.each(['F7', 'f6', 'f9', '', 7, true, ['f7']])('token inválido %p → 400 en `format` y no se crea nada', async (format) => {
      const res = await post({ name: 'Token malo', sport: 'futbol', format });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'format', message: FORMAT_ERROR }]);
      expect(__storedTeams()).toHaveLength(0);
    });
  });

  describe('AC3 · PATCH /api/teams/:teamId', () => {
    it('el capitán pone, cambia y quita el formato; persiste en el detalle', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol' });

      const set = await patch(teamId, { format: 'f5' });
      expect(set.status).toBe(200);
      expect(set.body.data.format).toBe('f5');

      const changed = await patch(teamId, { format: 'f11' });
      expect(changed.status).toBe(200);
      expect(changed.body.data.format).toBe('f11');
      expect((await detail(teamId)).body.data.format).toBe('f11');

      const cleared = await patch(teamId, { format: null });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.format).toBeNull();
      expect(storedFormat(teamId)).toBeNull();
    });

    it('un PATCH que no menciona `format` ni `sport` no toca el formato', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f7' });
      const res = await patch(teamId, { name: 'Pumas FC', logoUrl: 'https://cdn.fenix.app/logo.png' });
      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Pumas FC');
      expect(res.body.data.format).toBe('f7');
    });

    it.each(['basquetbol', 'otro'])('si el deporte pasa a %s, el formato queda en null', async (sport) => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f7' });
      const res = await patch(teamId, { sport });
      expect(res.status).toBe(200);
      expect(res.body.data.sport).toBe(sport);
      expect(res.body.data.format).toBeNull();
      expect(storedFormat(teamId)).toBeNull();
    });

    it('volver a fútbol no revive el formato anterior; se puede poner otro en el mismo PATCH', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f7' });
      await patch(teamId, { sport: 'otro' });

      const back = await patch(teamId, { sport: 'futbol' });
      expect(back.status).toBe(200);
      expect(back.body.data.format).toBeNull();

      await patch(teamId, { sport: 'basquetbol' });
      const both = await patch(teamId, { sport: 'futbol', format: 'f11' });
      expect(both.status).toBe(200);
      expect(both.body.data.sport).toBe('futbol');
      expect(both.body.data.format).toBe('f11');
    });

    it('fútbol → fútbol con el mismo deporte en el body conserva el formato', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f5' });
      const res = await patch(teamId, { sport: 'futbol' });
      expect(res.status).toBe(200);
      expect(res.body.data.format).toBe('f5');
    });

    it('equipo que no es de fútbol: poner formato → 400 en `format` y no cambia nada', async () => {
      const teamId = await createTeam({ name: 'Cesteros', sport: 'basquetbol' });
      const res = await patch(teamId, { name: 'Otro nombre', format: 'f7' });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Datos de equipo inválidos',
        errors: [{ field: 'format', message: FORMAT_SPORT_ERROR }],
      });
      const after = (await detail(teamId)).body.data;
      expect(after.name).toBe('Cesteros');
      expect(after.format).toBeNull();
    });

    it('equipo que no es de fútbol: `format: null` es un no-op válido', async () => {
      const teamId = await createTeam({ name: 'Cesteros', sport: 'basquetbol' });
      const res = await patch(teamId, { format: null });
      expect(res.status).toBe(200);
      expect(res.body.data.format).toBeNull();
    });

    it('deporte que no es fútbol + formato en el mismo body → 400 en `format`, sin cambiar el deporte', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f7' });
      const res = await patch(teamId, { sport: 'basquetbol', format: 'f5' });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
      const after = (await detail(teamId)).body.data;
      expect(after.sport).toBe('futbol');
      expect(after.format).toBe('f7');
    });

    it.each(['F5', 'f8', '', 11, ['f5']])('token inválido %p → 400 en `format`', async (format) => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f7' });
      const res = await patch(teamId, { format });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'format', message: FORMAT_ERROR }]);
      expect(storedFormat(teamId)).toBe('f7');
    });

    it('autorización como hoy: jugador 403, no-miembro 404, sin token 401; el formato no cambia', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f7' });

      const asPlayer = await patch(teamId, { format: 'f5' }, player);
      expect(asPlayer.status).toBe(403);
      expect(asPlayer.body).toEqual({ status: 'error', message: 'Solo el capitán puede realizar esta acción' });

      const asOutsider = await patch(teamId, { format: 'f5' }, outsider);
      expect(asOutsider.status).toBe(404);
      expect(asOutsider.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });

      const anonymous = await request(app).patch(`/api/teams/${teamId}`).send({ format: 'f5' });
      expect(anonymous.status).toBe(401);

      expect(storedFormat(teamId)).toBe('f7');
    });

    it('equipo archivado → 404 (no se edita el formato)', async () => {
      const archived = __seedTeam({ name: 'Viejo', sport: 'futbol', format: 'f7', archived: true });
      __seedTeamMember({ teamId: archived.id, userId: captain.id, role: 'capitan' });
      const res = await patch(archived.id, { format: 'f5' });
      expect(res.status).toBe(404);
      expect(storedFormat(archived.id)).toBe('f7');
    });

    it.each([{ format: 'f7' }, { sport: 'otro' }, { sport: 'futbol', format: 'f5' }])(
      'con %j va en UNA transacción: lock_timeout, FOR UPDATE del equipo (único lock raw) y TX_OPTIONS',
      async (body) => {
        const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol' });
        const setsBefore = __lockTimeoutSets();
        const txBefore = __transactionOptions().length;
        const locksBefore = __rawLockLog().length;
        const res = await patch(teamId, body);
        expect(res.status).toBe(200);
        expect(__lockTimeoutSets()).toBe(setsBefore + 1);
        expect(__rawLockLog().slice(locksBefore)).toEqual(['team:update']);
        expect(__transactionOptions().slice(txBefore)).toEqual([TX_OPTIONS]);
      },
    );

    it('sin `format` ni `sport` ni `comunaIds` sigue sin abrir transacción (camino de siempre)', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol', format: 'f7' });
      const setsBefore = __lockTimeoutSets();
      const txBefore = __transactionOptions().length;
      const res = await patch(teamId, { name: 'Pumas FC' });
      expect(res.status).toBe(200);
      expect(__lockTimeoutSets()).toBe(setsBefore);
      expect(__transactionOptions()).toHaveLength(txBefore);
    });

    it('`format` + `comunaIds` en el mismo PATCH: ambos se aplican en la misma transacción', async () => {
      const teamId = await createTeam({ name: 'Los Pumas', sport: 'futbol' });
      const setsBefore = __lockTimeoutSets();
      const res = await patch(teamId, { format: 'f11', comunaIds: ['nunoa', 'macul'] });
      expect(res.status).toBe(200);
      expect(res.body.data.format).toBe('f11');
      expect(res.body.data.comunas.map((comuna: { id: string }) => comuna.id)).toEqual(['macul', 'nunoa']);
      expect(__lockTimeoutSets()).toBe(setsBefore + 1);
    });

    it('formato inválido para el deporte guardado + `comunaIds`: 400 y las comunas no se reemplazan', async () => {
      const teamId = await createTeam({ name: 'Cesteros', sport: 'basquetbol', comunaIds: ['nunoa'] });
      const res = await patch(teamId, { format: 'f7', comunaIds: ['macul'] });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
      const after = (await detail(teamId)).body.data;
      expect(after.comunas.map((comuna: { id: string }) => comuna.id)).toEqual(['nunoa']);
      expect(after.format).toBeNull();
    });
  });

  describe('AC1 y AC4 · vistas y equipos existentes', () => {
    it('equipos previos a la migración (fila sin formato): detalle y lista salen con format null y todo funciona', async () => {
      const legacy = __seedTeam({ name: 'Legado', sport: 'futbol' });
      __seedTeamMember({ teamId: legacy.id, userId: captain.id, role: 'capitan' });
      __seedTeamMember({ teamId: legacy.id, userId: player.id, role: 'jugador' });

      const asCaptain = await detail(legacy.id);
      expect(asCaptain.status).toBe(200);
      expect(asCaptain.body.data.format).toBeNull();
      const asPlayer = await detail(legacy.id, player);
      expect(asPlayer.status).toBe(200);
      expect(asPlayer.body.data.format).toBeNull();

      const list = await request(app).get('/api/teams').set('Authorization', bearer(captain));
      expect(list.body.data.teams).toEqual([expect.objectContaining({ id: legacy.id, format: null })]);

      const renamed = await patch(legacy.id, { name: 'Legado FC' });
      expect(renamed.status).toBe(200);
      expect(renamed.body.data.format).toBeNull();
    });

    it('TeamSummaryView (GET /api/teams) lleva `format` para capitán y jugador', async () => {
      const f5 = await createTeam({ name: 'Cinco', sport: 'futbol', format: 'f5' });
      const none = await createTeam({ name: 'Sin formato', sport: 'futbol' });
      const basket = await createTeam({ name: 'Cesteros', sport: 'basquetbol' });

      for (const user of [captain, player]) {
        const res = await request(app).get('/api/teams').set('Authorization', bearer(user));
        expect(res.status).toBe(200);
        const byId = new Map<string, { format: unknown }>(
          (res.body.data.teams as { id: string; format: unknown }[]).map((team) => [team.id, team]),
        );
        expect(byId.get(f5)?.format).toBe('f5');
        expect(byId.get(none)?.format).toBeNull();
        expect(byId.get(basket)?.format).toBeNull();
        for (const team of res.body.data.teams) {
          expect(Object.keys(team)).toContain('format');
        }
      }
    });

    it('TeamDetailView lleva `format` también para un jugador (no es dato del capitán)', async () => {
      const teamId = await createTeam({ name: 'Once', sport: 'futbol', format: 'f11' });
      const res = await detail(teamId, player);
      expect(res.status).toBe(200);
      expect(res.body.data.format).toBe('f11');
    });
  });

  describe('AC5 · el formato no limita el plantel', () => {
    it('un equipo f5 admite más de 5 miembros (y más de 10)', async () => {
      const teamId = await createTeam({ name: 'Cinco', sport: 'futbol', format: 'f5' });
      for (let i = 0; i < 10; i += 1) {
        const extra = await seedUser(`extra${i}@fenix.app`, `Extra ${i}`);
        await addMemberViaApi(app, captain, teamId, extra.email);
      }
      const res = await detail(teamId);
      expect(res.body.data.members).toHaveLength(12);
      expect(res.body.data.format).toBe('f5');
    });

    it('bajar el formato con el plantel ya grande no falla ni quita a nadie', async () => {
      const teamId = await createTeam({ name: 'Once', sport: 'futbol', format: 'f11' });
      for (let i = 0; i < 6; i += 1) {
        const extra = await seedUser(`extra${i}@fenix.app`, `Extra ${i}`);
        await addMemberViaApi(app, captain, teamId, extra.email);
      }
      const res = await patch(teamId, { format: 'f5' });
      expect(res.status).toBe(200);
      expect(res.body.data.format).toBe('f5');
      expect(res.body.data.members).toHaveLength(8);
    });
  });
});
