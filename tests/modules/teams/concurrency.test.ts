import request from 'supertest';
import {
  addMemberViaApi,
  bearer,
  createTeamViaApi,
  createTestApp,
  seedUser,
  type TestUser,
} from '../../helpers/teamsTestUtils';
import {
  __rawLockLog,
  __resetMockPrisma,
  __seedTeamMember,
  __storedTeamMembers,
  prisma,
} from '../../helpers/prismaMock';
import { CANNOT_REMOVE_CAPTAIN_MESSAGE, CAPTAIN_ONLY_BY_TRANSFER_MESSAGE, CAPTAIN_TRANSFER_CONFLICT_MESSAGE } from '../../../src/modules/teams/service';

/**
 * SCRUM-31: integridad de capitanía bajo concurrencia. El mock no tiene
 * concurrencia real: se simula el error que Postgres/Prisma devuelve cuando
 * otra transacción ganó la carrera (P2002 por el índice único parcial
 * `team_members_one_captain_per_team`, P2025 por fila ya borrada).
 * La verificación contra Postgres real se documenta en el PR.
 */
function prismaError(code: 'P2002' | 'P2025', target?: unknown): Error {
  const error = new Error(`simulated ${code}`) as Error & { code?: string; meta?: unknown };
  error.code = code;
  if (target !== undefined) {
    error.meta = { modelName: 'TeamMember', target };
  }
  return error;
}

const TRANSFER_CONFLICT = CAPTAIN_TRANSFER_CONFLICT_MESSAGE;
const MEMBER_NOT_FOUND = 'El usuario no es miembro del equipo';
const ONLY_BY_TRANSFER = CAPTAIN_ONLY_BY_TRANSFER_MESSAGE;
const CANNOT_REMOVE_CAPTAIN = CANNOT_REMOVE_CAPTAIN_MESSAGE;
const NOT_CAPTAIN = 'Solo el capitán puede realizar esta acción';
const TEAM_NOT_FOUND = 'Equipo no encontrado';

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

  function captainsOf(id: string): string[] {
    return __storedTeamMembers()
      .filter((m) => m.teamId === id && m.role === 'capitan')
      .map((m) => m.userId);
  }

  /** Simula que otro request quitó al jugador justo antes de esta escritura. */
  async function deletePlayerBehindTheScenes(): Promise<void> {
    await prisma.teamMember.delete({ where: { teamId_userId: { teamId, userId: player.id } } });
  }

  describe('transferencia de capitanía', () => {
    it('degrada al solicitante (condicionado a capitan) ANTES de promover al destino (condicionado a jugador)', async () => {
      const updateMany = jest.spyOn(prisma.teamMember, 'updateMany');

      const res = await transfer(player);

      expect(res.status).toBe(200);
      expect(updateMany.mock.calls).toEqual([
        [{ where: { teamId, userId: captain.id, role: 'capitan' }, data: { role: 'jugador' } }],
        [{ where: { teamId, userId: player.id, role: 'jugador' }, data: { role: 'capitan' } }],
      ]);
      expect(captainsOf(teamId)).toEqual([player.id]);
    });

    it('P2002 del índice único parcial (meta.target ["teamId"]) → 409 con mensaje claro', async () => {
      jest
        .spyOn(prisma.teamMember, 'updateMany')
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(prismaError('P2002', ['teamId']));

      const res = await transfer(player);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: TRANSFER_CONFLICT });
    });

    it('P2002 con meta.target = nombre del índice → 409', async () => {
      jest
        .spyOn(prisma.teamMember, 'updateMany')
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(prismaError('P2002', 'team_members_one_captain_per_team'));

      expect((await transfer(player)).status).toBe(409);
    });

    it('P2002 de OTRA restricción (o sin meta) NO se enmascara como 409 → 500', async () => {
      jest
        .spyOn(prisma.teamMember, 'updateMany')
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(prismaError('P2002', ['teamId', 'userId']))
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(prismaError('P2002'));

      expect((await transfer(player)).status).toBe(500);
      expect((await transfer(player)).status).toBe(500);
    });

    it('el solicitante ya no es capitán al degradar (count=0, transferencia concurrente) → 409 sin promover', async () => {
      const updateMany = jest
        .spyOn(prisma.teamMember, 'updateMany')
        .mockResolvedValueOnce({ count: 0 });

      const res = await transfer(player);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: TRANSFER_CONFLICT });
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('promover no afecta filas y el destino ya no es miembro (quitado en carrera) → 404', async () => {
      const original = prisma.teamMember.updateMany.bind(prisma.teamMember);
      jest
        .spyOn(prisma.teamMember, 'updateMany')
        .mockImplementationOnce(original)
        .mockImplementationOnce(async () => {
          await deletePlayerBehindTheScenes();
          return { count: 0 };
        });

      const res = await transfer(player);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: MEMBER_NOT_FOUND });
    });

    it('promover no afecta filas y el destino sigue siendo miembro → 409', async () => {
      jest
        .spyOn(prisma.teamMember, 'updateMany')
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });

      const res = await transfer(player);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: TRANSFER_CONFLICT });
    });

    it('un error inesperado dentro de la transacción sigue siendo 500', async () => {
      jest
        .spyOn(prisma.teamMember, 'updateMany')
        .mockResolvedValueOnce({ count: 1 })
        .mockRejectedValueOnce(new Error('boom'));

      expect((await transfer(player)).status).toBe(500);
    });
  });

  describe('degradar (role=jugador)', () => {
    it('degradar a OTRO miembro que es capitán (lectura tras una transferencia en carrera) → 409 sin escribir', async () => {
      const other = await seedUser('otro@fenix.app', 'Otro Capitán');
      // Estado que una transferencia concurrente produce desde la óptica de este request.
      __seedTeamMember({ teamId, userId: other.id, role: 'capitan' });
      const updateMany = jest.spyOn(prisma.teamMember, 'updateMany');
      const update = jest.spyOn(prisma.teamMember, 'update');

      const res = await request(app)
        .patch(`/api/teams/${teamId}/members/${other.id}`)
        .set('Authorization', bearer(captain))
        .send({ role: 'jugador' });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: ONLY_BY_TRANSFER });
      expect(updateMany).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(captainsOf(teamId).sort()).toEqual([captain.id, other.id].sort());
    });

    it('degradar a un jugador es idempotente y no escribe', async () => {
      const updateMany = jest.spyOn(prisma.teamMember, 'updateMany');

      const res = await request(app)
        .patch(`/api/teams/${teamId}/members/${player.id}`)
        .set('Authorization', bearer(captain))
        .send({ role: 'jugador' });

      expect(res.status).toBe(200);
      expect(updateMany).not.toHaveBeenCalled();
    });
  });

  describe('quitar miembro', () => {
    it('bloquea la fila del capitán solicitante (no-op condicionado) y borra al destino solo si es jugador', async () => {
      const updateMany = jest.spyOn(prisma.teamMember, 'updateMany');
      const deleteMany = jest.spyOn(prisma.teamMember, 'deleteMany');

      const res = await remove(player);

      expect(res.status).toBe(204);
      expect(updateMany).toHaveBeenCalledWith({
        where: { teamId, userId: captain.id, role: 'capitan' },
        data: { role: 'capitan' },
      });
      expect(deleteMany).toHaveBeenCalledWith({
        where: { teamId, userId: player.id, role: 'jugador' },
      });
      expect(updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        deleteMany.mock.invocationCallOrder[0],
      );
      expect(captainsOf(teamId)).toEqual([captain.id]);
    });

    it('el solicitante dejó de ser capitán (transferencia en carrera) → 403 sin borrar', async () => {
      jest.spyOn(prisma.teamMember, 'updateMany').mockResolvedValueOnce({ count: 0 });
      const deleteMany = jest.spyOn(prisma.teamMember, 'deleteMany');

      const res = await remove(player);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({ status: 'error', message: NOT_CAPTAIN });
      expect(deleteMany).not.toHaveBeenCalled();
    });

    it('doble remove concurrente: el delete no afecta filas y el destino ya no está → 404 (mensaje existente)', async () => {
      jest.spyOn(prisma.teamMember, 'deleteMany').mockImplementationOnce(async () => {
        await deletePlayerBehindTheScenes();
        return { count: 0 };
      });

      const res = await remove(player);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: MEMBER_NOT_FOUND });
    });

    it('el destino ahora es capitán → 409 y NO se borra (nunca 0 capitanes)', async () => {
      const other = await seedUser('otro@fenix.app', 'Otro Capitán');
      __seedTeamMember({ teamId, userId: other.id, role: 'capitan' });

      const res = await remove(other);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: CANNOT_REMOVE_CAPTAIN });
      expect(captainsOf(teamId)).toContain(other.id);
    });

    it('un error inesperado en el delete sigue siendo 500', async () => {
      jest.spyOn(prisma.teamMember, 'deleteMany').mockRejectedValueOnce(new Error('boom'));

      expect((await remove(player)).status).toBe(500);
    });

    it('remove secuencial repetido: 204 y luego 404', async () => {
      expect((await remove(player)).status).toBe(204);
      const again = await remove(player);
      expect(again.status).toBe(404);
      expect(again.body).toEqual({ status: 'error', message: MEMBER_NOT_FOUND });
    });
  });
  /**
   * SCRUM-153: el equipo se archiva entre el pre-chequeo (`requireCaptain`, sin
   * lock) y la transacción. Se simula archivándolo justo al abrir el
   * `$transaction`; la verificación con lock real está en
   * tests/integration/teams.archivedInTx.int.test.ts.
   */
  describe('equipo archivado en carrera (SCRUM-153)', () => {
    function archiveWhenTransactionStarts(): void {
      const realTransaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
      jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...args: unknown[]) => {
        await prisma.team.update({ where: { id: teamId }, data: { archived: true } });
        return realTransaction(...args);
      }) as unknown as typeof prisma.$transaction);
    }

    it('transferencia: el primer lock es FOR SHARE del equipo y, archivado, → 404 sin tocar roles', async () => {
      archiveWhenTransactionStarts();
      const locksBefore = __rawLockLog().length;
      const updateMany = jest.spyOn(prisma.teamMember, 'updateMany');

      const res = await transfer(player);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: TEAM_NOT_FOUND });
      expect(__rawLockLog().slice(locksBefore)).toEqual(['team:share']);
      expect(updateMany).not.toHaveBeenCalled();
      expect(captainsOf(teamId)).toEqual([captain.id]);
    });

    it('quitar miembro: archivado → 404 y el jugador sigue siendo miembro', async () => {
      archiveWhenTransactionStarts();
      const locksBefore = __rawLockLog().length;
      const deleteMany = jest.spyOn(prisma.teamMember, 'deleteMany');

      const res = await remove(player);

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: TEAM_NOT_FOUND });
      expect(__rawLockLog().slice(locksBefore)).toEqual(['team:share']);
      expect(deleteMany).not.toHaveBeenCalled();
      expect(__storedTeamMembers().some((m) => m.teamId === teamId && m.userId === player.id)).toBe(true);
    });

    it('sin carrera: FOR SHARE del equipo ANTES de los locks de TeamMember', async () => {
      const locksBefore = __rawLockLog().length;
      const queryRaw = jest.spyOn(prisma, '$queryRaw');
      const updateMany = jest.spyOn(prisma.teamMember, 'updateMany');

      expect((await transfer(player)).status).toBe(200);
      expect(__rawLockLog().slice(locksBefore)).toEqual(['team:share']);
      expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(updateMany.mock.invocationCallOrder[0]);

      const deleteMany = jest.spyOn(prisma.teamMember, 'deleteMany');
      expect((await request(app).delete(`/api/teams/${teamId}/members/${captain.id}`).set('Authorization', bearer(player))).status).toBe(204);
      expect(queryRaw.mock.invocationCallOrder[1]).toBeLessThan(updateMany.mock.invocationCallOrder[2]);
      expect(updateMany.mock.invocationCallOrder[2]).toBeLessThan(deleteMany.mock.invocationCallOrder[0]);
    });
  });
});
