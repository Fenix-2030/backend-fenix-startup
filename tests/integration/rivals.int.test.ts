import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  prisma,
  resetDatabase,
  type IntUser,
} from './helpers/db';

/**
 * SCRUM-46 (SCRUM-41 · B) contra PostgreSQL 17 REAL: la SQL de
 * GET /api/teams/:teamId/rivals (filtro, conteo de comunas en común, orden,
 * búsqueda sin mayúsculas ni tildes, comodines literales, LIMIT/OFFSET y
 * `total` con el mismo WHERE).
 *
 * Mundo:
 * - U capitán de "Mi Equipo" (fútbol; comunas nunoa, macul, providencia).
 * - Candidatos de fútbol con 3, 1, 1 (empate de fecha), 0 y 0 comunas en común.
 * - Excluidos: básquetbol, archivado, el propio equipo, uno donde U es jugador
 *   y otro donde U es capitán (todos comparten 3 comunas: si se colaran,
 *   quedarían primeros).
 */
const T0 = new Date('2026-01-01T12:00:00.000Z');

function at(minutes: number): Date {
  return new Date(T0.getTime() + minutes * 60_000);
}

describeIntegration('Rivales sugeridos (SCRUM-46, Postgres real)', () => {
  const app = createIntegrationApp();
  let captain: IntUser;
  let player: IntUser;
  let other: IntUser;
  let myTeamId: string;

  async function team(
    id: string,
    name: string,
    options: { sport?: string; archived?: boolean; createdAt: Date; comunas?: string[] },
  ): Promise<string> {
    await prisma.team.create({
      data: {
        id,
        name,
        sport: options.sport ?? 'futbol',
        archived: options.archived ?? false,
        createdAt: options.createdAt,
      },
    });
    await prisma.teamMember.create({ data: { teamId: id, userId: other.id, role: 'capitan' } });
    if (options.comunas && options.comunas.length > 0) {
      await prisma.teamComuna.createMany({ data: options.comunas.map((comunaId) => ({ teamId: id, comunaId })) });
    }
    return id;
  }

  function rivals(query = '', user: IntUser = captain, teamId = myTeamId): request.Test {
    return request(app).get(`/api/teams/${teamId}/rivals${query}`).set('Authorization', bearerFor(user));
  }

  beforeAll(async () => {
    await resetDatabase();
    captain = await createUser('u@int.fenix.test');
    player = await createUser('j@int.fenix.test');
    other = await createUser('otro@int.fenix.test');

    myTeamId = 'mi-equipo';
    await prisma.team.create({ data: { id: myTeamId, name: 'Mi Equipo', sport: 'futbol', createdAt: at(0) } });
    await prisma.teamMember.createMany({
      data: [
        { teamId: myTeamId, userId: captain.id, role: 'capitan' },
        { teamId: myTeamId, userId: player.id, role: 'jugador' },
      ],
    });
    await prisma.teamComuna.createMany({
      data: ['nunoa', 'macul', 'providencia'].map((comunaId) => ({ teamId: myTeamId, comunaId })),
    });

    // Candidatos válidos
    await team('r3', 'Ñuñoa FC', { createdAt: at(1), comunas: ['nunoa', 'macul', 'providencia', 'santiago'] });
    await team('r1-b', 'san miguel', { createdAt: at(5), comunas: ['nunoa', 'la-florida'] });
    await team('r1-a', 'Pingüinos', { createdAt: at(5), comunas: ['macul'] });
    await team('r0-old', 'Club 100% Real', { createdAt: at(2), comunas: ['la-florida'] });
    await team('r0-new', 'Los_Tigres', { createdAt: at(8) });
    await team('r0-x', 'LosXTigres', { createdAt: at(3) });
    await team('r0-1000', 'Club 1000 Real', { createdAt: at(4) });

    // Excluidos
    const shared3 = ['nunoa', 'macul', 'providencia'];
    await team('x-basquet', 'Ñuñoa Basket', { sport: 'basquetbol', createdAt: at(9), comunas: shared3 });
    await team('x-archivado', 'Ñuñoa Viejo', { archived: true, createdAt: at(9), comunas: shared3 });
    await team('x-jugador', 'Ñuñoa Amigos', { createdAt: at(9), comunas: shared3 });
    await prisma.teamMember.create({ data: { teamId: 'x-jugador', userId: captain.id, role: 'jugador' } });
    await prisma.team.create({ data: { id: 'x-capitan', name: 'Ñuñoa Dos', sport: 'futbol', createdAt: at(9) } });
    await prisma.teamMember.create({ data: { teamId: 'x-capitan', userId: captain.id, role: 'capitan' } });
    await prisma.teamComuna.createMany({ data: shared3.map((comunaId) => ({ teamId: 'x-capitan', comunaId })) });
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  const FULL_ORDER = ['r3', 'r1-a', 'r1-b', 'r0-new', 'r0-1000', 'r0-x', 'r0-old'];

  it('AC-B1/B2: orden por comunas en común, luego más reciente, luego id; excluye otro deporte, archivados, el propio y donde soy miembro', async () => {
    const res = await rivals();

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const data = res.body.data;
    expect(data.teams.map((t: { id: string }) => t.id)).toEqual(FULL_ORDER);
    expect(data.teams.map((t: { sharedComunas: number }) => t.sharedComunas)).toEqual([3, 1, 1, 0, 0, 0, 0]);
    expect(data.total).toBe(7);
    expect(data.limit).toBe(20);
    expect(data.offset).toBe(0);
    expect(data.teamHasComunas).toBe(true);
  });

  it('cada rival trae solo datos públicos y sus comunas ordenadas por nombre (AC-B5)', async () => {
    const res = await rivals();

    expect(res.body.data.teams[0]).toEqual({
      id: 'r3',
      name: 'Ñuñoa FC',
      sport: 'futbol',
      logoUrl: null,
      comunas: [
        { id: 'macul', nombre: 'Macul' },
        { id: 'nunoa', nombre: 'Ñuñoa' },
        { id: 'providencia', nombre: 'Providencia' },
        { id: 'santiago', nombre: 'Santiago' },
      ],
      sharedComunas: 3,
    });
    expect(res.body.data.teams[4].comunas).toEqual([]);
    const body = JSON.stringify(res.body);
    expect(body).not.toContain('@');
    expect(body).not.toContain('"members"');
    expect(body).not.toContain('memberCount');
  });

  it('paginación: limit/offset sobre el mismo orden y total constante', async () => {
    const first = await rivals('?limit=3&offset=0');
    const second = await rivals('?limit=3&offset=3');
    const third = await rivals('?limit=3&offset=6');
    const beyond = await rivals('?limit=3&offset=50');

    expect(first.body.data.teams.map((t: { id: string }) => t.id)).toEqual(FULL_ORDER.slice(0, 3));
    expect(second.body.data.teams.map((t: { id: string }) => t.id)).toEqual(FULL_ORDER.slice(3, 6));
    expect(third.body.data.teams.map((t: { id: string }) => t.id)).toEqual(FULL_ORDER.slice(6));
    expect(beyond.body.data.teams).toEqual([]);
    for (const res of [first, second, third, beyond]) {
      expect(res.body.data.total).toBe(7);
    }
    expect(second.body.data).toMatchObject({ limit: 3, offset: 3 });
  });

  it.each([
    ['nunoa', ['r3']],
    ['ÑUÑOA', ['r3']],
    ['SAN', ['r1-b']],
    ['pinguinos', ['r1-a']],
    ['  tigres  ', ['r0-new', 'r0-x']],
  ])('AC-B3: q=%s filtra sin distinguir mayúsculas ni tildes', async (q, expected) => {
    const res = await rivals(`?q=${encodeURIComponent(q)}`);

    expect(res.status).toBe(200);
    expect(res.body.data.teams.map((t: { id: string }) => t.id)).toEqual(expected);
    expect(res.body.data.total).toBe(expected.length);
  });

  it('AC-B3: % y _ son texto literal', async () => {
    const percent = await rivals(`?q=${encodeURIComponent('0%')}`);
    const underscore = await rivals(`?q=${encodeURIComponent('s_T')}`);
    const backslash = await rivals(`?q=${encodeURIComponent('\\%')}`);

    expect(percent.body.data.teams.map((t: { id: string }) => t.id)).toEqual(['r0-old']);
    expect(underscore.body.data.teams.map((t: { id: string }) => t.id)).toEqual(['r0-new']);
    expect(backslash.status).toBe(200);
    expect(backslash.body.data).toMatchObject({ teams: [], total: 0 });
  });

  it('AC-B3: total y paginación respetan el filtro', async () => {
    const res = await rivals(`?q=club&limit=1&offset=1`);

    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(2);
    expect(res.body.data.teams.map((t: { id: string }) => t.id)).toEqual(['r0-old']);
  });

  it('teamHasComunas=false: igual devuelve la lista, todos con 0 y por fecha/id', async () => {
    await prisma.teamComuna.deleteMany({ where: { teamId: myTeamId } });
    try {
      const res = await rivals();

      expect(res.status).toBe(200);
      expect(res.body.data.teamHasComunas).toBe(false);
      expect(res.body.data.teams.map((t: { sharedComunas: number }) => t.sharedComunas)).toEqual([0, 0, 0, 0, 0, 0, 0]);
      expect(res.body.data.teams.map((t: { id: string }) => t.id)).toEqual([
        'r0-new',
        'r1-a',
        'r1-b',
        'r0-1000',
        'r0-x',
        'r0-old',
        'r3',
      ]);
    } finally {
      await prisma.teamComuna.createMany({
        data: ['nunoa', 'macul', 'providencia'].map((comunaId) => ({ teamId: myTeamId, comunaId })),
      });
    }
  });

  it('AC-B4: jugador → 403 · no miembro → 404 · archivado → 404 · id mal formado → 400', async () => {
    const asPlayer = await rivals('', player);
    const asOther = await rivals('', other);
    const archived = await rivals('', other, 'x-archivado');
    const malformed = await rivals('', captain, 'id%20malo');

    expect(asPlayer.status).toBe(403);
    expect(asPlayer.body).toEqual({ status: 'error', message: 'Solo el capitán puede buscar rivales' });
    expect(asOther.status).toBe(404);
    expect(asOther.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    expect(archived.status).toBe(404);
    expect(archived.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    expect(malformed.status).toBe(400);
  });

  it.each([
    ['?limit=0', 'limit'],
    ['?limit=51', 'limit'],
    ['?offset=-1', 'offset'],
    ['?q=a', 'q'],
    [`?q=${'a'.repeat(61)}`, 'q'],
  ])('AC-B6: %s → 400 errors[{field:%s}]', async (query, field) => {
    const res = await rivals(query);

    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field, message: expect.any(String) }]);
  });
});
