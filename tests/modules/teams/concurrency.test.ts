import request from 'supertest';
import {
  addMemberViaApi,
  bearer,
  createTeamViaApi,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import { __resetMockPrisma, __storedTeamMembers, prisma } from '../../helpers/prismaMock';

/**
 * SCRUM-31: integridad de capitanía bajo concurrencia. El mock no tiene
 * concurrencia real: se simula el error que Postgres/Prisma devuelve cuando
 * otra transacción ganó la carrera (P2002 por el índice único parcial
 * `team_members_one_captain_per_team`, P2025 por fila ya borrada).
 * La verificación contra Postgres real se documenta en el PR.
 */
function prismaError(code: 'P2002' | 'P2025'): Error {
  const error = new Error(`simulated ${code}`) as Error & { code?: string };
  error.code = code;
  return error;
}

const TRANSFER_CONFLICT = 'Otra transferencia de capitanía está en curso; recargá e intentá de nuevo';
const MEMBER_NOT_FOUND = 'El usuario no es miembro del equipo';

describe('Teams — concurrencia de capitanía y membresías (SCRUM-31)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let teamId: string;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    captain = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    player = await seedUser('jugador@fenix.app', 'Jugador Uno');
    const team = await createTeamViaApi(app, captain, { name: 'Los Pumas', sport: 'futbol' });
    teamId = team.id as string;
    await addMemberViaApi(app, captain, teamId, player.email);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function transfer(to: TestUser): request.Test {
    return request(app)
      .patch(`/api/teams/${teamId}/members/${to.id}`)
      .set('Authorization', bearer(captain))
      .send({ role: 'capitan' });
  }

  function remove(target: TestUser): request.Test {
    return request(app)
      .delete(`/api/teams/${teamId}/members/${target.id}`)
      .set('Authorization', bearer(captain));
  }

  describe('transferencia de capitanía', () => {
    it('degrada al capitán actual ANTES de promover al destino (orden requerido por el índice)', async () => {
      const updateMany = jest.spyOn(prisma.teamMember, 'updateMany');
      const update = jest.spyOn(prisma.teamMember, 'update');

      const res = await transfer(player);

      expect(res.status).toBe(200);
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledWith({
        where: { teamId, userId: captain.id, role: 'capitan' },
        data: { role: 'jugador' },
      });
      expect(update).toHaveBeenCalledWith({
        where: { teamId_userId: { teamId, userId: player.id } },
        data: { role: 'capitan' },
      });
      expect(updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        update.mock.invocationCallOrder[0],
      );
      const captains = __storedTeamMembers().filter((m) => m.teamId === teamId && m.role === 'capitan');
      expect(captains.map((m) => m.userId)).toEqual([player.id]);
    });

    it('P2002 del índice único parcial (otra transferencia ya promovió) → 409 con mensaje claro', async () => {
      jest.spyOn(prisma.teamMember, 'update').mockRejectedValueOnce(prismaError('P2002'));

      const res = await transfer(player);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: TRANSFER_CONFLICT });
    });

    it('el solicitante ya no es capitán al degradar (count=0, transferencia concurrente) → 409 sin promover', async () => {
      jest.spyOn(prisma.teamMember, 'updateMany').mockResolvedValueOnce({ count: 0 });
      const update = jest.spyOn(prisma.teamMember, 'update');

      const res = await transfer(player);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: TRANSFER_CONFLICT });
      expect(update).not.toHaveBeenCalled();
    });

    it('P2025 (el destino fue quitado concurrentemente) → 404 en vez de 500', async () => {
      jest.spyOn(prisma.teamMember, 'update').mockRejectedValueOnce(prismaError('P2025'));

      const res = await transfer(player);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: MEMBER_NOT_FOUND });
    });

    it('un error inesperado dentro de la transacción sigue siendo 500', async () => {
      jest.spyOn(prisma.teamMember, 'update').mockRejectedValueOnce(new Error('boom'));

      const res = await transfer(player);

      expect(res.status).toBe(500);
    });
  });

  describe('quitar miembro', () => {
    it('P2025 en el delete (doble remove concurrente) → 404 con el mensaje del 404 existente', async () => {
      jest.spyOn(prisma.teamMember, 'delete').mockRejectedValueOnce(prismaError('P2025'));

      const res = await remove(player);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: MEMBER_NOT_FOUND });
    });

    it('un error inesperado en el delete sigue siendo 500', async () => {
      jest.spyOn(prisma.teamMember, 'delete').mockRejectedValueOnce(new Error('boom'));

      const res = await remove(player);

      expect(res.status).toBe(500);
    });

    it('remove secuencial repetido: 204 y luego 404', async () => {
      expect((await remove(player)).status).toBe(204);
      const again = await remove(player);
      expect(again.status).toBe(404);
      expect(again.body).toEqual({ status: 'error', message: MEMBER_NOT_FOUND });
    });
  });
});
