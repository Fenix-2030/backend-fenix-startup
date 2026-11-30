import request from 'supertest';
import {
  addMemberViaApi,
  bearer,
  createTeamViaApi,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import { INVALID_COMUNA_IDS_CASES } from '../../helpers/comunasTestUtils';
import {
  __lockTimeoutSets,
  __rawLockLog,
  __resetMockPrisma,
  __seedTeam,
  __seedTeamComunas,
  __seedTeamMember,
  __seedUserComunas,
  __storedTeamById,
  __storedTeamComunas,
  __storedTeamMembers,
  __storedTeams,
} from '../../helpers/prismaMock';

describe('Comunas del equipo (SCRUM-45)', () => {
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

  function linksOf(teamId: string): string[] {
    return __storedTeamComunas()
      .filter((link) => link.teamId === teamId)
      .map((link) => link.comunaId)
      .sort();
  }

  describe('POST /api/teams (AC-A6)', () => {
    it('sin comunaIds → copia las del capitán (ordenadas)', async () => {
      await __seedUserComunas(captain.id, ['providencia', 'macul']);
      const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
      expect(team.comunas).toEqual([
        { id: 'macul', nombre: 'Macul' },
        { id: 'providencia', nombre: 'Providencia' },
      ]);
      expect(linksOf(team.id as string)).toEqual(['macul', 'providencia']);
    });

    it('con comunaIds → usa esas (no las del capitán)', async () => {
      await __seedUserComunas(captain.id, ['macul']);
      const res = await request(app)
        .post('/api/teams')
        .set('Authorization', bearer(captain))
        .send({ name: 'Los Pumas', sport: 'futbol', comunaIds: ['nunoa', 'la-florida'] });
      expect(res.status).toBe(201);
      expect(res.body.data.comunas).toEqual([
        { id: 'la-florida', nombre: 'La Florida' },
        { id: 'nunoa', nombre: 'Ñuñoa' },
      ]);
      expect(linksOf(res.body.data.id)).toEqual(['la-florida', 'nunoa']);
    });

    it('capitán sin comunas → equipo con comunas: []', async () => {
      const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
      expect(team.comunas).toEqual([]);
      expect(__storedTeamComunas()).toEqual([]);
    });

    it('la copia es independiente: cambiar luego las del capitán no cambia las del equipo', async () => {
      await __seedUserComunas(captain.id, ['macul']);
      const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
      await request(app)
        .put('/api/users/me/comunas')
        .set('Authorization', bearer(captain))
        .send({ comunaIds: ['santiago'] });
      expect(linksOf(team.id as string)).toEqual(['macul']);
    });

    it('crea en UNA transacción con lock_timeout', async () => {
      await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
      expect(__lockTimeoutSets()).toBe(1);
    });

    it.each(INVALID_COMUNA_IDS_CASES)('AC-A4: con $name → 400 sin crear equipo', async ({ value, message }) => {
      const res = await request(app)
        .post('/api/teams')
        .set('Authorization', bearer(captain))
        .send({ name: 'Los Pumas', sport: 'futbol', comunaIds: value });
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Datos de equipo inválidos',
        errors: [{ field: 'comunaIds', message }],
      });
      expect(__storedTeams()).toEqual([]);
      expect(__storedTeamMembers()).toEqual([]);
      expect(__storedTeamComunas()).toEqual([]);
    });
  });

  describe('PATCH /api/teams/:id (AC-A7)', () => {
    let teamId: string;

    beforeEach(async () => {
      await __seedUserComunas(captain.id, ['macul', 'nunoa']);
      const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
      teamId = team.id as string;
      await addMemberViaApi(app, captain, teamId, player.email);
    });

    it('el capitán reemplaza las comunas con un PATCH solo de comunaIds', async () => {
      const before = __storedTeamById(teamId)!.updatedAt;
      const res = await request(app)
        .patch(`/api/teams/${teamId}`)
        .set('Authorization', bearer(captain))
        .send({ comunaIds: ['santiago'] });
      expect(res.status).toBe(200);
      expect(res.body.data.comunas).toEqual([{ id: 'santiago', nombre: 'Santiago' }]);
      expect(res.body.data.name).toBe('Los Pumas');
      expect(linksOf(teamId)).toEqual(['santiago']);
      expect(__storedTeamById(teamId)!.updatedAt).not.toEqual(before);
    });

    it('PATCH con campos + comunaIds aplica ambos en UNA transacción con lock del equipo', async () => {
      const locksBefore = __lockTimeoutSets();
      const rawLocksBefore = __rawLockLog().length;
      const res = await request(app)
        .patch(`/api/teams/${teamId}`)
        .set('Authorization', bearer(captain))
        .send({ name: 'Nuevo', comunaIds: ['vitacura', 'las-condes'] });
      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Nuevo');
      expect(res.body.data.comunas.map((c: { id: string }) => c.id)).toEqual(['las-condes', 'vitacura']);
      expect(__lockTimeoutSets()).toBe(locksBefore + 1);
      expect(__rawLockLog().slice(rawLocksBefore)).toEqual(['team:update']);
    });

    it('PATCH sin comunaIds no toca las comunas', async () => {
      const res = await request(app)
        .patch(`/api/teams/${teamId}`)
        .set('Authorization', bearer(captain))
        .send({ name: 'Otro' });
      expect(res.status).toBe(200);
      expect(linksOf(teamId)).toEqual(['macul', 'nunoa']);
    });

    it('un jugador → 403 y no cambia nada', async () => {
      const res = await request(app)
        .patch(`/api/teams/${teamId}`)
        .set('Authorization', bearer(player))
        .send({ comunaIds: ['santiago'] });
      expect(res.status).toBe(403);
      expect(linksOf(teamId)).toEqual(['macul', 'nunoa']);
    });

    it('un no miembro → 404 y no cambia nada', async () => {
      const res = await request(app)
        .patch(`/api/teams/${teamId}`)
        .set('Authorization', bearer(outsider))
        .send({ comunaIds: ['santiago'] });
      expect(res.status).toBe(404);
      expect(linksOf(teamId)).toEqual(['macul', 'nunoa']);
    });

    it.each(INVALID_COMUNA_IDS_CASES)('con $name → 400 sin cambiar nada', async ({ value, message }) => {
      const res = await request(app)
        .patch(`/api/teams/${teamId}`)
        .set('Authorization', bearer(captain))
        .send({ name: 'No Aplica', comunaIds: value });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'comunaIds', message }]);
      expect(linksOf(teamId)).toEqual(['macul', 'nunoa']);
      expect(__storedTeamById(teamId)!.name).toBe('Los Pumas');
    });
  });

  describe('PATCH: carreras resueltas bajo lock (mock)', () => {
    it('equipo archivado → 404 (pre-chequeo)', async () => {
      const team = __seedTeam({ name: 'Viejo', sport: 'futbol', archived: true });
      __seedTeamMember({ teamId: team.id, userId: captain.id, role: 'capitan' });
      const res = await request(app)
        .patch(`/api/teams/${team.id}`)
        .set('Authorization', bearer(captain))
        .send({ comunaIds: ['santiago'] });
      expect(res.status).toBe(404);
      expect(__storedTeamComunas()).toEqual([]);
    });
  });

  describe('GET /api/teams y /api/teams/:id (AC-A8)', () => {
    it('incluyen comunas ordenadas por equipo', async () => {
      const a = __seedTeam({ name: 'A', sport: 'futbol' });
      const b = __seedTeam({ name: 'B', sport: 'futbol' });
      __seedTeamMember({ teamId: a.id, userId: captain.id, role: 'capitan' });
      __seedTeamMember({ teamId: b.id, userId: captain.id, role: 'jugador' });
      await __seedTeamComunas(a.id, ['san-miguel', 'nunoa', 'buin']);

      const list = await request(app).get('/api/teams').set('Authorization', bearer(captain));
      expect(list.status).toBe(200);
      const byId = new Map(list.body.data.teams.map((t: { id: string }) => [t.id, t]));
      expect((byId.get(a.id) as { comunas: unknown }).comunas).toEqual([
        { id: 'buin', nombre: 'Buin' },
        { id: 'nunoa', nombre: 'Ñuñoa' },
        { id: 'san-miguel', nombre: 'San Miguel' },
      ]);
      expect((byId.get(b.id) as { comunas: unknown }).comunas).toEqual([]);

      const detail = await request(app).get(`/api/teams/${a.id}`).set('Authorization', bearer(captain));
      expect(detail.body.data.comunas.map((c: { id: string }) => c.id)).toEqual(['buin', 'nunoa', 'san-miguel']);
    });

    it('sin equipos → teams: [] (sin consultar team_comunas)', async () => {
      const list = await request(app).get('/api/teams').set('Authorization', bearer(outsider));
      expect(list.body.data.teams).toEqual([]);
    });
  });
});
