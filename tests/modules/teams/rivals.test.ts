import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { __resetMockPrisma, __seedTeam, __seedTeamComunas, __seedTeamMember } from '../../helpers/prismaMock';
import { findRivals, type RivalRow, type RivalsPage } from '../../../src/modules/teams/rivalsRepository';

/**
 * SCRUM-46: GET /api/teams/:teamId/rivals (unit, mock de Prisma).
 * La SQL vive aislada en rivalsRepository y aquí se mockea `findRivals`
 * (el mock de Prisma es fail-closed con `$queryRaw` desconocido); la SQL real
 * (orden, exclusiones, tildes, paginación) se prueba en
 * tests/integration/rivals.int.test.ts.
 */
jest.mock('../../../src/modules/teams/rivalsRepository', () => {
  const actual = jest.requireActual('../../../src/modules/teams/rivalsRepository');
  return { ...actual, findRivals: jest.fn() };
});

const findRivalsMock = findRivals as jest.MockedFunction<typeof findRivals>;

function row(id: string, sharedComunas: number, extra: Partial<RivalRow> = {}): RivalRow {
  return {
    id,
    name: `Equipo ${id}`,
    sport: 'futbol',
    logoUrl: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    sharedComunas,
    ...extra,
  };
}

function page(rows: RivalRow[], total = rows.length, teamHasComunas = true): RivalsPage {
  return { rows, total, teamHasComunas };
}

describe('GET /api/teams/:teamId/rivals (SCRUM-46)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    findRivalsMock.mockReset();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
    outsider = await seedUser('ajeno@fenix.app', 'Usuario Ajeno');
    __seedTeam({ id: 'team-1', name: 'Los Pumas', sport: 'basquetbol' });
    __seedTeamMember({ teamId: 'team-1', userId: captain.id, role: 'capitan' });
    __seedTeamMember({ teamId: 'team-1', userId: player.id, role: 'jugador' });
  });

  function get(query = '', user: TestUser = captain, teamId = 'team-1'): request.Test {
    return request(app).get(`/api/teams/${teamId}/rivals${query}`).set('Authorization', bearer(user));
  }

  it('200: pasa equipo, usuario, deporte del equipo y defaults (limit 20, offset 0, sin búsqueda)', async () => {
    findRivalsMock.mockResolvedValue(page([]));

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'success',
      data: { teams: [], total: 0, limit: 20, offset: 0, teamHasComunas: true },
    });
    expect(findRivalsMock).toHaveBeenCalledTimes(1);
    expect(findRivalsMock).toHaveBeenCalledWith({
      teamId: 'team-1',
      userId: captain.id,
      sport: 'basquetbol',
      search: null,
      limit: 20,
      offset: 0,
    });
  });

  it('pasa q (con trim), limit y offset validados', async () => {
    findRivalsMock.mockResolvedValue(page([], 42));

    const res = await get(`?q=${encodeURIComponent('  Ñuñoa 100%_ ')}&limit=50&offset=40`);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ total: 42, limit: 50, offset: 40 });
    expect(findRivalsMock.mock.calls[0][0]).toMatchObject({ search: 'Ñuñoa 100%_', limit: 50, offset: 40 });
  });

  it('respeta el orden del repositorio y carga las comunas de la página ordenadas por nombre', async () => {
    __seedTeam({ id: 'r3', name: 'R3', sport: 'basquetbol' });
    __seedTeam({ id: 'r0', name: 'R0', sport: 'basquetbol' });
    await __seedTeamComunas('r3', ['providencia', 'nunoa', 'macul']);
    findRivalsMock.mockResolvedValue(
      page([row('r3', 3, { logoUrl: 'https://cdn.fenix.app/r3.png' }), row('r0', 0)], 2, true),
    );

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body.data.teams).toEqual([
      {
        id: 'r3',
        name: 'Equipo r3',
        sport: 'futbol',
        logoUrl: 'https://cdn.fenix.app/r3.png',
        comunas: [
          { id: 'macul', nombre: 'Macul' },
          { id: 'nunoa', nombre: 'Ñuñoa' },
          { id: 'providencia', nombre: 'Providencia' },
        ],
        sharedComunas: 3,
      },
      { id: 'r0', name: 'Equipo r0', sport: 'futbol', logoUrl: null, comunas: [], sharedComunas: 0 },
    ]);
  });

  it('teamHasComunas=false se propaga (la lista igual se devuelve)', async () => {
    findRivalsMock.mockResolvedValue(page([row('r0', 0)], 1, false));

    const res = await get();

    expect(res.body.data.teamHasComunas).toBe(false);
    expect(res.body.data.teams).toHaveLength(1);
  });

  it('AC-B5: el JSON no expone emails, miembros, capitán ni memberCount (aunque la fila traiga campos extra)', async () => {
    __seedTeam({ id: 'r1', name: 'R1', sport: 'basquetbol' });
    __seedTeamMember({ teamId: 'r1', userId: outsider.id, role: 'capitan' });
    const leaky = {
      ...row('r1', 1),
      members: [{ email: 'ajeno@fenix.app' }],
      captainEmail: 'ajeno@fenix.app',
      memberCount: 5,
    } as RivalRow;
    findRivalsMock.mockResolvedValue(page([leaky]));

    const res = await get();

    expect(res.status).toBe(200);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('@');
    expect(body).not.toContain('"members"');
    expect(body).not.toContain('memberCount');
    expect(body).not.toContain('captain');
    expect(Object.keys(res.body.data.teams[0]).sort()).toEqual(
      ['comunas', 'id', 'logoUrl', 'name', 'sharedComunas', 'sport'].sort(),
    );
  });

  describe('AC-B4: autorización', () => {
    it('jugador → 403 y no consulta rivales', async () => {
      const res = await get('', player);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ status: 'error', message: 'Solo el capitán puede buscar rivales' });
      expect(findRivalsMock).not.toHaveBeenCalled();
    });

    it('no miembro → 404', async () => {
      const res = await get('', outsider);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
      expect(findRivalsMock).not.toHaveBeenCalled();
    });

    it('equipo inexistente → 404', async () => {
      const res = await get('', captain, 'no-existe');

      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Equipo no encontrado');
    });

    it('equipo archivado → 404 (capitán y jugador)', async () => {
      __seedTeam({ id: 'team-arch', name: 'Archivado', sport: 'futbol', archived: true });
      __seedTeamMember({ teamId: 'team-arch', userId: captain.id, role: 'capitan' });
      __seedTeamMember({ teamId: 'team-arch', userId: player.id, role: 'jugador' });

      const asCaptain = await get('', captain, 'team-arch');
      const asPlayer = await get('', player, 'team-arch');

      expect(asCaptain.status).toBe(404);
      expect(asPlayer.status).toBe(404);
      expect(asCaptain.body.message).toBe('Equipo no encontrado');
      expect(findRivalsMock).not.toHaveBeenCalled();
    });

    it('id mal formado → 400', async () => {
      const res = await get('', captain, 'id%20malo');

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('El id del equipo es inválido');
    });

    it('sin token → 401', async () => {
      const res = await request(app).get('/api/teams/team-1/rivals');

      expect(res.status).toBe(401);
    });
  });

  describe('AC-B6: query inválida → 400 errors[{field}]', () => {
    it.each([
      ['?limit=0', 'limit'],
      ['?limit=51', 'limit'],
      ['?limit=abc', 'limit'],
      ['?limit=1.5', 'limit'],
      ['?offset=-1', 'offset'],
      ['?offset=x', 'offset'],
      ['?q=a', 'q'],
      ['?q=%20%20a%20%20', 'q'],
      ['?q=', 'q'],
      [`?q=${'a'.repeat(61)}`, 'q'],
      ['?q=ab&q=cd', 'q'],
    ])('%s → field %s', async (query, field) => {
      const res = await get(query);

      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: 'Parámetros de búsqueda inválidos',
        errors: [{ field, message: expect.any(String) }],
      });
      expect(findRivalsMock).not.toHaveBeenCalled();
    });

    it('reporta todos los campos inválidos a la vez', async () => {
      const res = await get('?q=a&limit=0&offset=-1');

      expect(res.status).toBe(400);
      expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual(['q', 'limit', 'offset']);
    });

    it('límites válidos: q de 2 y 60 caracteres, limit 1 y 50, offset 0', async () => {
      findRivalsMock.mockResolvedValue(page([]));

      for (const query of ['?q=ab', `?q=${'a'.repeat(60)}`, '?limit=1', '?limit=50', '?offset=0']) {
        const res = await get(query);
        expect(res.status).toBe(200);
      }
    });
  });
});
