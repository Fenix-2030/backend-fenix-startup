import request from 'supertest';
import {
  bearer,
  createTeamViaApi,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';

describe('PATCH /api/teams/:teamId (SCRUM-15, AC-05)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;
  let teamId: string;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
    outsider = await seedUser('ajeno@fenix.app', 'Usuario Ajeno');
    const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
    teamId = team.id as string;
    await request(app)
      .post(`/api/teams/${teamId}/members`)
      .set('Authorization', bearer(captain))
      .send({ email: player.email });
  });

  it('AC-05: el capitán edita y el cambio persiste', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain))
      .send({ name: 'Nuevo Nombre' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.name).toBe('Nuevo Nombre');

    const detail = await request(app)
      .get(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain));
    expect(detail.body.data.name).toBe('Nuevo Nombre');
    expect(detail.body.data.sport).toBe('futbol');
  });

  it('AC-05: PATCH parcial — puede cambiar sport y limpiar logoUrl con null', async () => {
    const sportRes = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain))
      .send({ sport: 'basquetbol' });
    expect(sportRes.status).toBe(200);
    expect(sportRes.body.data.sport).toBe('basquetbol');
    expect(sportRes.body.data.name).toBe('Los Pumas');

    const logoSet = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain))
      .send({ logoUrl: 'https://cdn.fenix.app/logo.png' });
    expect(logoSet.status).toBe(200);
    expect(logoSet.body.data.logoUrl).toBe('https://cdn.fenix.app/logo.png');

    const logoCleared = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain))
      .send({ logoUrl: null });
    expect(logoCleared.status).toBe(200);
    expect(logoCleared.body.data.logoUrl).toBeNull();
  });

  it('AC-05: un jugador (miembro no capitán) recibe 403', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(player))
      .send({ name: 'Nuevo' });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Solo el capitán puede realizar esta acción',
    });
  });

  it('AC-05: un no-miembro recibe 404', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(outsider))
      .send({ name: 'Nuevo' });

    expect(res.status).toBe(404);
  });

  it.each([
    { desc: 'body vacío', body: {} },
    { desc: 'solo campos desconocidos', body: { foo: 'bar' } },
    { desc: 'name vacío', body: { name: '' } },
    { desc: 'name con 61 caracteres', body: { name: 'a'.repeat(61) } },
    { desc: 'sport inválido', body: { sport: 'rugby' } },
    { desc: 'logoUrl inválida', body: { logoUrl: 'not-a-url' } },
  ])('400 con errores de validación — $desc', async ({ body }) => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(typeof res.body.message).toBe('string');
    expect(Array.isArray(res.body.errors)).toBe(true);
  });
});
