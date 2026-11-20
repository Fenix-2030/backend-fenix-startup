import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { clock } from '../../utils/clock';
import { lockMembershipShared, lockTeamsShared, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { readMemberIds, readTeamFormation, upsertTeamFormation } from './repository';
import { toFormationView, type FormationView } from './serialization';
import type { SaveFormationInput } from './validation';

/** Mismo 404 (status y message) que `GET /api/teams/:teamId` para un equipo inexistente. */
export const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
export const FORMATION_NOT_CAPTAIN_MESSAGE = 'Solo el capitán puede guardar la formación';
export const FORMATION_ARCHIVED_MESSAGE = 'El equipo está archivado: la formación ya no se puede cambiar';
export const FORMATION_NOT_A_MEMBER_MESSAGE = 'Solo puedes ubicar a miembros actuales del equipo';

/**
 * SCRUM-203 · Pizarra táctica: la formación del equipo.
 *
 * - La ve cualquier miembro actual (también con el equipo archivado, como el
 *   detalle del equipo). Quien no es miembro recibe el 404 de un equipo inexistente.
 * - La guarda solo el capitán (403 para un jugador) y no con el equipo archivado (409).
 * - Titulares = los `userId` ubicados en los cupos; banca = el resto de los
 *   miembros actuales (no se guarda: el frontend la deriva).
 */
export class FormationService {
  async get(userId: string, teamId: string): Promise<FormationView | null> {
    const membership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (!membership) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    const record = await readTeamFormation(teamId);
    // Se re-decide con el mismo snapshot: si lo quitaron entre las dos lecturas → 404.
    if (!record || !record.memberIds.includes(userId)) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    return record.formation === null ? null : toFormationView(record.formation, new Set(record.memberIds));
  }

  /**
   * UNA interactive transaction con `lock_timeout`. Orden de locks (dbLocks):
   *   1. Team FOR SHARE: espera a un archivado en curso; el INSERT con FK a
   *      "Team" toma FOR KEY SHARE, compatible con el propio FOR SHARE.
   *   2. TeamMember FOR SHARE (capitanía de quien guarda): una transferencia de
   *      capitanía concurrente espera, o ya rige.
   *   3. team_formations (INSERT … ON CONFLICT).
   * Los miembros se leen sin lock: si alguien sale del equipo justo después,
   * la lectura lo muestra como cupo libre.
   */
  async save(userId: string, teamId: string, input: SaveFormationInput): Promise<FormationView> {
    return prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const [team] = await lockTeamsShared(tx, [teamId]);
      const membership = team ? await lockMembershipShared(tx, teamId, userId) : null;
      if (!team || !membership) {
        throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
      }
      if (membership.role !== 'capitan') {
        throw new ApiError(403, FORMATION_NOT_CAPTAIN_MESSAGE);
      }
      if (team.archived) {
        throw new ApiError(409, FORMATION_ARCHIVED_MESSAGE);
      }
      const memberIds = new Set(await readMemberIds(tx, teamId));
      const outsider = input.slots.findIndex((slot) => slot.userId !== null && !memberIds.has(slot.userId));
      if (outsider >= 0) {
        throw new ApiError(422, FORMATION_NOT_A_MEMBER_MESSAGE, [
          { field: `slots[${outsider}].userId`, message: FORMATION_NOT_A_MEMBER_MESSAGE },
        ]);
      }
      const updatedAt = clock.now();
      await upsertTeamFormation(tx, teamId, input, updatedAt);
      return toFormationView({ ...input, updatedAt }, memberIds);
    }, TX_OPTIONS);
  }
}
