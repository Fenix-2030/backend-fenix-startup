import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import {
  toMatchDetail,
  toMatchSummary,
  type MatchDetailView,
  type MatchRow,
  type MatchSummaryView,
} from './serialization';
import { END_AT_ERROR, type CreateMatchInput, type ListMatchesQuery, type UpdateMatchInput } from './validation';

const MATCH_NOT_FOUND_MESSAGE = 'Partido no encontrado';
const NOT_OWNER_MESSAGE = 'Solo el dueño del partido puede realizar esta acción';
const NOT_EDITABLE_MESSAGE = 'Solo los partidos propuestos se pueden editar';
const NOT_TEAM_MEMBER_MESSAGE = 'Debés ser miembro de los equipos participantes';
const VENUE_NOT_FOUND_MESSAGE = 'Cancha no encontrada';
const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
const MATCH_INVALID_MESSAGE = 'Datos de partido inválidos';

/**
 * Servicio de partidos (SCRUM-17, match-path). Reglas (wire-contract congelado):
 * - POST: cualquier autenticado crea si es MIEMBRO (cualquier rol) de cada
 *   equipo declarado (403 si no); cancha/equipo inexistente o archivado → 404.
 *   El partido nace `propuesto` con owner = creador.
 * - Lectura SOLO participantes (owner o miembro de un equipo participante) →
 *   404 plano para el resto (sin leak de existencia).
 * - Transiciones acotadas: `propuesto → confirmado` (PATCH status, owner) ·
 *   `propuesto|confirmado → cancelado` (DELETE soft e idempotente, owner) ·
 *   `cancelado` es terminal. Solo `propuesto` es editable (409 fuera de estado).
 * - MVP SIN validación de solapamiento de horarios (llega con SCRUM-24): el
 *   partido registra cancha + horario manual; `propuesto` marca que NO está
 *   validado contra disponibilidad.
 */
export class MatchesService {
  /** Crea el partido y los enlaces match_teams en UNA transacción. */
  async create(input: CreateMatchInput, userId: string): Promise<MatchDetailView> {
    const venue = await prisma.venue.findUnique({ where: { id: input.venueId } });
    if (!venue || venue.archived) {
      throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
    }
    for (const teamId of input.teamIds) {
      const team = await prisma.team.findUnique({ where: { id: teamId } });
      if (!team || team.archived) {
        throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
      }
      const membership = await prisma.teamMember.findUnique({
        where: { teamId_userId: { teamId, userId } },
      });
      if (!membership) {
        throw new ApiError(403, NOT_TEAM_MEMBER_MESSAGE);
      }
    }
    const match = await prisma.$transaction(async (tx) => {
      const created = await tx.match.create({
        data: {
          sport: input.sport,
          venueId: input.venueId,
          startAt: input.startAt,
          endAt: input.endAt,
          ownerId: userId,
        },
      });
      for (const teamId of input.teamIds) {
        await tx.matchTeam.create({ data: { matchId: created.id, teamId } });
      }
      return created;
    });
    return this.getDetail(userId, match.id);
  }

  /**
   * Partidos donde soy owner o miembro de un equipo participante, ordenados
   * `startAt` asc (próximos primero). La participación se resuelve en app
   * sobre el resultado completo (el volumen MVP no justifica un SQL con joins
   * anidados — mismo criterio que el filtro de city de SCRUM-16).
   */
  async listMine(userId: string, query: ListMatchesQuery): Promise<{ matches: MatchSummaryView[] }> {
    const rows = await prisma.match.findMany({
      include: { venue: true, teams: { include: { team: true } } },
    });
    const memberships = await prisma.teamMember.findMany({ where: { userId } });
    const myTeamIds = new Set(memberships.map((m) => m.teamId));
    const mine = rows.filter(
      (match) => match.ownerId === userId || match.teams.some((t) => myTeamIds.has(t.teamId)),
    );
    const filtered = query.status === null ? mine : mine.filter((m) => m.status === query.status);
    filtered.sort((a, b) => a.startAt.getTime() - b.startAt.getTime());
    return { matches: filtered.map(toMatchSummary) };
  }

  /** Detalle para participantes; 404 plano si no existe O no participo. */
  async getDetail(userId: string, matchId: string): Promise<MatchDetailView> {
    const match = await this.findParticipantMatch(userId, matchId);
    const owner = await prisma.user.findUnique({ where: { id: match.ownerId } });
    return toMatchDetail(match, owner);
  }

  /**
   * Edición parcial (solo owner, solo en `propuesto`). `status` solo acepta la
   * transición a `confirmado` (ya validado en la capa de validación). El
   * reemplazo de `teamIds` re-valida canchas/equipos y membresía. Si se parchea
   * una sola fecha, el invariante `endAt > startAt` se re-chequea contra el
   * estado mergeado (match-path: el partido nunca queda con horario invertido).
   */
  async update(userId: string, matchId: string, patch: UpdateMatchInput): Promise<MatchDetailView> {
    const match = await this.findMatchForMutation(userId, matchId);
    if (match.status !== 'propuesto') {
      throw new ApiError(409, NOT_EDITABLE_MESSAGE);
    }
    if (patch.venueId !== undefined) {
      const venue = await prisma.venue.findUnique({ where: { id: patch.venueId } });
      if (!venue || venue.archived) {
        throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
      }
    }
    if (patch.teamIds !== undefined) {
      for (const teamId of patch.teamIds) {
        const team = await prisma.team.findUnique({ where: { id: teamId } });
        if (!team || team.archived) {
          throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
        }
        const membership = await prisma.teamMember.findUnique({
          where: { teamId_userId: { teamId, userId } },
        });
        if (!membership) {
          throw new ApiError(403, NOT_TEAM_MEMBER_MESSAGE);
        }
      }
    }
    const startAt = patch.startAt ?? match.startAt;
    const endAt = patch.endAt ?? match.endAt;
    if (endAt.getTime() <= startAt.getTime()) {
      throw new ApiError(400, MATCH_INVALID_MESSAGE, [{ field: 'endAt', message: END_AT_ERROR }]);
    }
    await prisma.$transaction(async (tx) => {
      const data: Record<string, unknown> = {};
      if (patch.sport !== undefined) data.sport = patch.sport;
      if (patch.venueId !== undefined) data.venueId = patch.venueId;
      if (patch.startAt !== undefined) data.startAt = patch.startAt;
      if (patch.endAt !== undefined) data.endAt = patch.endAt;
      if (patch.status !== undefined) data.status = patch.status;
      if (Object.keys(data).length > 0) {
        await tx.match.update({ where: { id: matchId }, data });
      }
      if (patch.teamIds !== undefined) {
        await tx.matchTeam.deleteMany({ where: { matchId } });
        for (const teamId of patch.teamIds) {
          await tx.matchTeam.create({ data: { matchId, teamId } });
        }
      }
    });
    return this.getDetail(userId, matchId);
  }

  /**
   * CANCELACIÓN SOFT e idempotente: marca `status: "cancelado"` (nunca borra
   * la fila — historial) y repetir la operación responde igual (204).
   * Permitida desde `propuesto` y `confirmado`; `cancelado` es terminal.
   */
  async cancel(userId: string, matchId: string): Promise<void> {
    const match = await this.findMatchForMutation(userId, matchId);
    if (match.status !== 'cancelado') {
      await prisma.match.update({ where: { id: matchId }, data: { status: 'cancelado' } });
    }
  }

  /** 404 si no existe o no participo; si existo pero no soy owner → 403. */
  private async findMatchForMutation(userId: string, matchId: string): Promise<MatchRow> {
    const match = await prisma.match.findUnique({
      where: { id: matchId },
      include: { venue: true, teams: { include: { team: true } } },
    });
    if (!match || !(await this.isParticipant(userId, match))) {
      throw new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
    }
    if (match.ownerId !== userId) {
      throw new ApiError(403, NOT_OWNER_MESSAGE);
    }
    return match;
  }

  /** 404 plano si no existe o no participo (lectura: sin leak de existencia). */
  private async findParticipantMatch(userId: string, matchId: string): Promise<MatchRow> {
    const match = await prisma.match.findUnique({
      where: { id: matchId },
      include: { venue: true, teams: { include: { team: true } } },
    });
    if (!match || !(await this.isParticipant(userId, match))) {
      throw new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
    }
    return match;
  }

  /** Participa si es owner o miembro (cualquier rol) de un equipo del partido. */
  private async isParticipant(userId: string, match: MatchRow): Promise<boolean> {
    if (match.ownerId === userId) {
      return true;
    }
    const memberships = await prisma.teamMember.findMany({ where: { userId } });
    const myTeamIds = new Set(memberships.map((m) => m.teamId));
    return (match.teams ?? []).some((t) => myTeamIds.has(t.teamId));
  }
}
