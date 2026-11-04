import request from 'supertest';
import { findTeamVenuePage, type TeamVenuePage } from '../../../src/modules/venues/teamOrderQuery';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedTeam, __seedTeamMember, __seedVenue } from '../../helpers/prismaMock';
import { REPEATED_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

/**
 * SCRUM-47 (AC-C3, unit): GET /api/venues?forTeamId. La SQL de orden y
 * paginación (teamOrderQuery) se MOCKEA acá —el mock de Prisma no emula SQL
 * arbitrario—; su comportamiento real se prueba en
 * tests/integration/venuesComuna.int.test.ts. Acá se verifica: autorización
 * (miembro de equipo activo), parámetros que recibe la SQL, carga por id
 * conservando el orden de la SQL e `inTeamComunas`.
 */
jest.mock('../../../src/modules/venues/teamOrderQuery', () => {
  const actual = jest.requireActual('../../../src/modules/venues/teamOrderQuery');
  return { ...actual, findTeamVenuePage: jest.fn() };
});

const findTeamVenuePageMock = findTeamVenuePage as jest.MockedFunction<typeof findTeamVenuePage>;

describe('GET /api/venues?forTeamId (SCRUM-47, AC-C3 unit)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;
  const TEAM_ID = 'team-a';

  beforeEach(async () => {
    __resetMockPrisma();
    findTeamVenuePageMock.mockReset();
    app = createTestApp();
    captain = await seedUser('cap@fenix.app', 'Capitán');
    player = await seedUser('jug@fenix.app', 'Jugador');
    outsider = await seedUser('x@fenix.app', 'Ajeno');
    __seedTeam({ id: TEAM_ID, name: 'A', sport: 'futbol' });
    __seedTeamMember({ teamId: TEAM_ID, userId: captain.id, role: 'capitan' });
    __seedTeamMember({ teamId: TEAM_ID, userId: player.id, role: 'jugador' });
    __seedVenue({ id: 'v-otra', name: 'Otra', ownerId: outsider.id, comunaId: 'macul' });
    __seedVenue({ id: 'v-nunoa', name: 'Ñuñoa', ownerId: outsider.id, comunaId: 'nunoa' });
    __seedVenue({ id: 'v-legacy', name: 'Legada', ownerId: outsider.id });
  });

  function page(value: TeamVenuePage): void {
    findTeamVenuePageMock.mockResolvedValue(value);
  }

  it('respeta el orden de la SQL, suma inTeamComunas y la comuna de cada cancha', async () => {
    page({
      rows: [
        { id: 'v-nunoa', inTeamComunas: true },
        { id: 'v-otra', inTeamComunas: false },
        { id: 'v-legacy', inTeamComunas: false },
      ],
      total: 3,
    });

    const res = await request(app).get(`/api/venues?forTeamId=${TEAM_ID}`).set('Authorization', bearer(player));

    expect(res.status).toBe(200);
    expect(res.body.data.venues.map((v: { id: string; inTeamComunas: boolean }) => [v.id, v.inTeamComunas])).toEqual([
      ['v-nunoa', true],
      ['v-otra', false],
      ['v-legacy', false],
    ]);
    expect(res.body.data.venues[0].comuna).toEqual({ id: 'nunoa', nombre: 'Ñuñoa' });
    expect(res.body.data.venues[2].comuna).toBeNull();
    expect(res.body.data).toMatchObject({ total: 3, limit: 20, offset: 0 });
  });

  it('pasa a la SQL todos los filtros (city normalizada, sport, comunaId, includeArchived, limit/offset)', async () => {
    page({ rows: [], total: 0 });

    const res = await request(app)
      .get(`/api/venues?forTeamId=${TEAM_ID}&city=%20C%C3%93RDOBA%20&sport=futbol&comunaId=nunoa&includeArchived=true&limit=5&offset=10`)
      .set('Authorization', bearer(captain));

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ venues: [], total: 0, limit: 5, offset: 10 });
    expect(findTeamVenuePageMock).toHaveBeenCalledTimes(1);
    expect(findTeamVenuePageMock.mock.calls[0][1]).toEqual({
      teamId: TEAM_ID,
      userId: captain.id,
      includeArchived: true,
      sport: 'futbol',
      comunaId: 'nunoa',
      cityNeedle: 'cordoba',
      limit: 5,
      offset: 10,
    });
  });

  it('sin filtros opcionales: nulls y defaults', async () => {
    page({ rows: [], total: 0 });

    await request(app).get(`/api/venues?forTeamId=${TEAM_ID}`).set('Authorization', bearer(captain));

    expect(findTeamVenuePageMock.mock.calls[0][1]).toMatchObject({
      sport: null,
      comunaId: null,
      cityNeedle: null,
      includeArchived: false,
      limit: 20,
      offset: 0,
    });
  });

  it('un id que la SQL devolvió pero ya no se puede cargar se omite (defensivo)', async () => {
    page({ rows: [{ id: 'v-fantasma', inTeamComunas: true }, { id: 'v-otra', inTeamComunas: false }], total: 2 });

    const res = await request(app).get(`/api/venues?forTeamId=${TEAM_ID}`).set('Authorization', bearer(captain));

    expect(res.body.data.venues.map((v: { id: string }) => v.id)).toEqual(['v-otra']);
  });

  it('no miembro → 404 "Equipo no encontrado" y no se consulta la SQL', async () => {
    const res = await request(app).get(`/api/venues?forTeamId=${TEAM_ID}`).set('Authorization', bearer(outsider));

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Equipo no encontrado');
    expect(findTeamVenuePageMock).not.toHaveBeenCalled();
  });

  it('equipo inexistente → 404', async () => {
    const res = await request(app).get('/api/venues?forTeamId=no-existe').set('Authorization', bearer(captain));

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Equipo no encontrado');
  });

  it('equipo archivado → 404 aunque sea miembro', async () => {
    __seedTeam({ id: 'team-arch', name: 'B', sport: 'futbol', archived: true });
    __seedTeamMember({ teamId: 'team-arch', userId: captain.id, role: 'capitan' });

    const res = await request(app).get('/api/venues?forTeamId=team-arch').set('Authorization', bearer(captain));

    expect(res.status).toBe(404);
    expect(findTeamVenuePageMock).not.toHaveBeenCalled();
  });

  it.each([
    { desc: 'vacío', query: 'forTeamId=', message: 'forTeamId debe ser un id de equipo válido' },
    { desc: 'con caracteres inválidos', query: 'forTeamId=bad%20id!', message: 'forTeamId debe ser un id de equipo válido' },
    // SCRUM-92: el repetido lo rechaza el chequeo de forma (mismo status y field; mensaje de repetido).
    { desc: 'repetido (array)', query: 'forTeamId=a&forTeamId=b', message: REPEATED_QUERY_PARAM_ERROR },
  ])('forTeamId $desc → 400', async ({ query, message }) => {
    const res = await request(app).get(`/api/venues?${query}`).set('Authorization', bearer(captain));

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
    expect(res.body.errors).toEqual([{ field: 'forTeamId', message }]);
  });

  it('comunaId inexistente → 400 antes de chequear el equipo', async () => {
    const res = await request(app)
      .get(`/api/venues?forTeamId=${TEAM_ID}&comunaId=atlantida`)
      .set('Authorization', bearer(outsider));

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'comunaId', message: 'Comuna inválida: atlantida' }]);
    expect(findTeamVenuePageMock).not.toHaveBeenCalled();
  });
});
