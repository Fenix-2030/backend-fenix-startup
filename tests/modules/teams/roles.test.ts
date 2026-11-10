import request from 'supertest';
import {
  bearer,
  createTeamViaApi,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import { __resetMockPrisma } from '../../helpers/prismaMock';
import { CAPTAIN_SELF_MESSAGE } from '../../../src/modules/teams/service';

describe('PATCH /api/teams/:teamId/members/:userId (SCRUM-15, AC-08)', () => {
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

  it('AC-08: promover a jugador transfiere la capitanía — 200 con el promovido capitan y el anterior jugador (exactamente 1 capitán)', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}/members/${player.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    const members = res.body.data.members as { userId: string; role: string }[];
    const promoted = members.find((m) => m.userId === player.id);
    const previous = members.find((m) => m.userId === captain.id);
    expect(promoted?.role).toBe('capitan');
    expect(previous?.role).toBe('jugador');
    expect(members.filter((m) => m.role === 'capitan')).toHaveLength(1);
  });

  it('AC-08: tras la transferencia, el ex-capitán ya no puede mutar (403)', async () => {
    await request(app)
      .patch(`/api/teams/${teamId}/members/${player.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });

    const res = await request(app)
      .patch(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain))
      .send({ name: 'Intento' });

    expect(res.status).toBe(403);
  });

  it('AC-08: el capitán NO puede degradarse a sí mismo → 409', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}/members/${captain.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'jugador' });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      status: 'error',
      message: CAPTAIN_SELF_MESSAGE,
    });
  });

  it('idempotente: cambiar a un jugador a jugador o al capitán a capitán → 200 sin cambios', async () => {
    const jugadorRes = await request(app)
      .patch(`/api/teams/${teamId}/members/${player.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'jugador' });
    expect(jugadorRes.status).toBe(200);

    const capitanRes = await request(app)
      .patch(`/api/teams/${teamId}/members/${captain.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });
    expect(capitanRes.status).toBe(200);

    const detail = await request(app)
      .get(`/api/teams/${teamId}`)
      .set('Authorization', bearer(captain));
    const members = detail.body.data.members as { userId: string; role: string }[];
    expect(members.filter((m) => m.role === 'capitan')).toHaveLength(1);
    expect(members.find((m) => m.userId === captain.id)?.role).toBe('capitan');
  });

  it('target no miembro → 404', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}/members/${outsider.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      status: 'error',
      message: 'El usuario no es miembro del equipo',
    });
  });

  it('rol inválido → 400', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}/members/${player.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'entrenador' });

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
  });

  it('un jugador (miembro no capitán) recibe 403', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}/members/${captain.id}`)
      .set('Authorization', bearer(player))
      .send({ role: 'jugador' });

    expect(res.status).toBe(403);
  });

  it('un no-miembro recibe 404', async () => {
    const res = await request(app)
      .patch(`/api/teams/${teamId}/members/${player.id}`)
      .set('Authorization', bearer(outsider))
      .send({ role: 'capitan' });

    expect(res.status).toBe(404);
  });
});

/**
 * SCRUM-113: la respuesta de la transferencia se arma DENTRO de la
 * transacción (con el `tx`). Si el equipo no está al leerlo ahí (defensivo:
 * hoy no hay borrado físico), 404 plano, sin emails.
 */
describe('PATCH transferencia de capitanía: lectura de la respuesta en la transacción (SCRUM-113)', () => {
  it('equipo ausente al leer la respuesta dentro de la transacción → 404 "Equipo no encontrado"', async () => {
    __resetMockPrisma();
    const app = createTestApp();
    const captain = await seedUser('cap113@fenix.app', 'Capitán 113');
    const player = await seedUser('jug113@fenix.app', 'Jugador 113');
    const team = await createTeamViaApi(app, captain, { name: 'Equipo 113', sport: 'futbol' });
    const teamId = team.id as string;
    await request(app).post(`/api/teams/${teamId}/members`).set('Authorization', bearer(captain)).send({ email: player.email });

    const { prisma } = jest.requireMock<typeof import('../../../src/config/prisma')>('../../../src/config/prisma');
    const realTx = prisma.$transaction.bind(prisma) as (fn: (tx: unknown) => Promise<unknown>, o?: object) => Promise<unknown>;
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(((fn: (tx: unknown) => Promise<unknown>, o?: object) =>
      realTx(async (tx) => {
        const txTeam = (tx as { team: { findUnique: (...a: unknown[]) => Promise<unknown> } }).team;
        jest.spyOn(txTeam, 'findUnique').mockResolvedValueOnce(null);
        return fn(tx);
      }, o)) as never);

    const res = await request(app)
      .patch(`/api/teams/${teamId}/members/${player.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
    expect(res.text).not.toContain('@fenix.app');
    jest.restoreAllMocks();
  });
});
