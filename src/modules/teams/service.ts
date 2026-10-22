import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import {
  toMemberView,
  toTeamDetail,
  toTeamSummary,
  type MemberView,
  type TeamDetailView,
  type TeamMemberRow,
  type TeamRow,
  type TeamSummaryView,
} from './serialization';
import type { CreateTeamInput, MemberRole, UpdateTeamInput } from './validation';

const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
const NOT_CAPTAIN_MESSAGE = 'Solo el capitán puede realizar esta acción';
const MEMBER_NOT_FOUND_MESSAGE = 'El usuario no es miembro del equipo';
const EMAIL_NOT_REGISTERED_MESSAGE = 'No existe un usuario registrado con ese email';
const ALREADY_MEMBER_MESSAGE = 'El usuario ya es miembro del equipo';
const CAPTAIN_SELF_MESSAGE = 'Transferí la capitanía o eliminá el equipo';
export const CAPTAIN_TRANSFER_CONFLICT_MESSAGE =
  'Otra transferencia de capitanía está en curso; recargá e intentá de nuevo';

/**
 * Servicio de equipos y membresías (SCRUM-15). Reglas de autorización:
 * - Cualquier miembro: GET list/detalle (incluye equipos archivados).
 * - Solo capitán: crear nada más que su rol en editar/archivar/miembros.
 * - No-miembro: 404 plano (sin leak de existencia).
 * - Mutaciones sobre equipos archivados: 404 (soft-delete efectivo).
 * - Invariante "exactamente 1 capitán" garantizado en transacción y, desde
 *   SCRUM-31, respaldado en DB por el índice único parcial
 *   `team_members_one_captain_per_team` (violación P2002 → 409).
 * - Carreras (SCRUM-31): P2025 de un miembro borrado concurrentemente → 404.
 */
export class TeamsService {
  /** Crea el equipo y al creador como capitán en UNA transacción. */
  async create(input: CreateTeamInput, userId: string): Promise<TeamDetailView> {
    const team = await prisma.$transaction(async (tx) => {
      const created = await tx.team.create({
        data: { name: input.name, sport: input.sport, logoUrl: input.logoUrl },
      });
      await tx.teamMember.create({
        data: { teamId: created.id, userId, role: 'capitan' },
      });
      return created;
    });
    return this.getDetail(userId, team.id);
  }

  /** Equipos donde soy miembro; default excluye archivados; createdAt desc. */
  async listMine(
    userId: string,
    includeArchived: boolean,
  ): Promise<{ teams: TeamSummaryView[] }> {
    const memberships = await prisma.teamMember.findMany({
      where: { userId },
      include: { team: true },
    });
    const rows: { team: TeamRow; myRole: string }[] = [];
    for (const membership of memberships) {
      if (!membership.team) {
        continue; // inconsistencia defensiva (FK garantiza team)
      }
      if (!includeArchived && membership.team.archived) {
        continue;
      }
      rows.push({ team: membership.team, myRole: membership.role });
    }
    rows.sort((a, b) => b.team.createdAt.getTime() - a.team.createdAt.getTime());
    const teams: TeamSummaryView[] = [];
    for (const row of rows) {
      const memberCount = await prisma.teamMember.count({ where: { teamId: row.team.id } });
      teams.push(toTeamSummary(row.team, memberCount, row.myRole));
    }
    return { teams };
  }

  /** Detalle para miembros (incluidos equipos archivados); 404 plano si no. */
  async getDetail(userId: string, teamId: string): Promise<TeamDetailView> {
    const { team } = await this.requireMember(userId, teamId);
    const members = await prisma.teamMember.findMany({
      where: { teamId },
      include: { user: { select: { id: true, email: true, nombre: true } } },
      orderBy: { joinedAt: 'asc' },
    });
    return toTeamDetail(team, members);
  }

  async update(userId: string, teamId: string, patch: UpdateTeamInput): Promise<TeamDetailView> {
    await this.requireCaptain(userId, teamId);
    await prisma.team.update({ where: { id: teamId }, data: patch });
    return this.getDetail(userId, teamId);
  }

  /** SOFT-DELETE: marca archived=true; la fila y las membresías se conservan. */
  async archive(userId: string, teamId: string): Promise<void> {
    await this.requireCaptain(userId, teamId);
    await prisma.team.update({ where: { id: teamId }, data: { archived: true } });
  }

  /** Agrega como jugador a un usuario YA registrado (resuelto por email). */
  async addMember(userId: string, teamId: string, email: string): Promise<MemberView> {
    await this.requireCaptain(userId, teamId);
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      throw new ApiError(404, EMAIL_NOT_REGISTERED_MESSAGE);
    }
    let member: TeamMemberRow;
    try {
      member = await prisma.teamMember.create({
        data: { teamId, userId: user.id, role: 'jugador' },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ApiError(409, ALREADY_MEMBER_MESSAGE);
      }
      throw err;
    }
    return toMemberView({
      ...member,
      user: { id: user.id, email: user.email, nombre: user.nombre },
    });
  }

  /**
   * Cambia el rol de un miembro. Transferencia de capitanía (SCRUM-31), en UNA
   * transacción y en este orden (el índice único parcial no admite 2 capitanes
   * ni siquiera transitoriamente):
   *   1. degradar al capitán actual (el que pide la transferencia) a `jugador`,
   *      exigiendo que SIGA siendo capitán (count=1); si una transferencia
   *      concurrente ya lo degradó → 409;
   *   2. promover al destino. Si otra transferencia concurrente ya promovió a
   *      otro miembro, el índice lanza P2002 → 409.
   * P2025 (destino borrado concurrentemente) → 404.
   */
  async changeRole(
    userId: string,
    teamId: string,
    targetUserId: string,
    role: MemberRole,
  ): Promise<TeamDetailView> {
    await this.requireCaptain(userId, teamId);
    const target = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId: targetUserId } },
    });
    if (!target) {
      throw new ApiError(404, MEMBER_NOT_FOUND_MESSAGE);
    }
    if (target.role === role) {
      return this.getDetail(userId, teamId); // idempotente
    }
    if (role === 'jugador' && targetUserId === userId) {
      throw new ApiError(409, CAPTAIN_SELF_MESSAGE);
    }
    try {
      await prisma.$transaction(async (tx) => {
        if (role === 'capitan') {
          const demoted = await tx.teamMember.updateMany({
            where: { teamId, userId, role: 'capitan' },
            data: { role: 'jugador' },
          });
          if (demoted.count !== 1) {
            throw new ApiError(409, CAPTAIN_TRANSFER_CONFLICT_MESSAGE);
          }
        }
        await tx.teamMember.update({
          where: { teamId_userId: { teamId, userId: targetUserId } },
          data: { role },
        });
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ApiError(409, CAPTAIN_TRANSFER_CONFLICT_MESSAGE);
      }
      if (isRecordNotFoundError(err)) {
        throw new ApiError(404, MEMBER_NOT_FOUND_MESSAGE);
      }
      throw err;
    }
    return this.getDetail(userId, teamId);
  }

  /** Quita a cualquier jugador; el capitán no puede quitarse a sí mismo. */
  async removeMember(userId: string, teamId: string, targetUserId: string): Promise<void> {
    await this.requireCaptain(userId, teamId);
    if (targetUserId === userId) {
      throw new ApiError(409, CAPTAIN_SELF_MESSAGE);
    }
    const target = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId: targetUserId } },
    });
    if (!target) {
      throw new ApiError(404, MEMBER_NOT_FOUND_MESSAGE);
    }
    try {
      await prisma.teamMember.delete({
        where: { teamId_userId: { teamId, userId: targetUserId } },
      });
    } catch (err) {
      // SCRUM-31: doble remove concurrente — el otro request ya lo borró.
      if (isRecordNotFoundError(err)) {
        throw new ApiError(404, MEMBER_NOT_FOUND_MESSAGE);
      }
      throw err;
    }
  }

  private async requireMember(userId: string, teamId: string): Promise<{ team: TeamRow }> {
    const membership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (!membership) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    const team = await prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    return { team };
  }

  /** 404 si no soy miembro (o no existe) · 403 si no soy capitán · 404 si archivado. */
  private async requireCaptain(userId: string, teamId: string): Promise<void> {
    const membership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (!membership) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    if (membership.role !== 'capitan') {
      throw new ApiError(403, NOT_CAPTAIN_MESSAGE);
    }
    const team = await prisma.team.findUnique({ where: { id: teamId } });
    if (!team) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    if (team.archived) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}

function isRecordNotFoundError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2025';
}
