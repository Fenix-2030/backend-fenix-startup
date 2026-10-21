import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import {
  findTeamBySide,
  isRivalCaptain,
  toMatchDetail,
  toMatchSummary,
  toMatchViewer,
  type MatchDetailView,
  type MatchRow,
  type MatchSummaryView,
  type ViewerMembershipRow,
} from './serialization';
import { CANCELLABLE_STATUSES, type CreateMatchInput, type ListMatchesQuery, type MatchStatus } from './validation';

export const MATCH_NOT_FOUND_MESSAGE = 'Partido no encontrado';
export const NOT_OWNER_MESSAGE = 'Solo el dueño del partido puede realizar esta acción';
export const VENUE_NOT_FOUND_MESSAGE = 'Cancha no encontrada';
export const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
export const NOT_PROPOSER_CAPTAIN_MESSAGE = 'Solo el capitán puede proponer partidos';
export const NOT_RIVAL_CAPTAIN_MESSAGE = 'Solo el capitán del equipo rival puede aceptar o rechazar';
export const NOT_PENDING_MESSAGE = 'El partido ya no está pendiente de respuesta';
export const LEGACY_MATCH_MESSAGE = 'El partido no tiene un equipo rival asignado';
export const ARCHIVED_TEAM_MESSAGE = 'Uno de los equipos está archivado';
export const NOT_CANCELLABLE_MESSAGE = 'El partido no se puede cancelar en este estado';
export const SELF_PROPOSAL_MESSAGE = 'No podés proponer un partido a un equipo que capitaneás';
export const SPORT_MISMATCH_MESSAGE =
  'El deporte debe coincidir con el de ambos equipos y estar admitido por la cancha';
const MATCH_INVALID_MESSAGE = 'Datos de partido inválidos';

/** Respuesta del capitán rival a una propuesta. */
export type MatchDecision = 'accept' | 'reject';

const DECISION_TARGET_STATUS: Record<MatchDecision, MatchStatus> = {
  accept: 'confirmado',
  reject: 'rechazado',
};

/** Cliente de lectura/escritura: el singleton o el `tx` de una interactive transaction. */
type Db = Prisma.TransactionClient;

/** Include estándar de lectura: cancha + enlaces match_teams con su equipo. */
const MATCH_INCLUDE = { venue: true, teams: { include: { team: true } } } as const;

/** Orden total y estable del listado (desempate por id para paginar sin saltos). */
const MATCH_LIST_ORDER: Prisma.MatchOrderByWithRelationInput[] = [{ startAt: 'asc' }, { id: 'asc' }];

/**
 * Servicio de partidos (SCRUM-17 + SCRUM-39, match-path). Reglas:
 * - POST: solo el CAPITÁN del equipo proponente propone a un equipo rival
 *   (no necesita ser miembro del rival). Se persiste `side` de cada equipo.
 * - Lectura SOLO participantes (owner o miembro de un equipo del partido) →
 *   404 plano para el resto (sin leak de existencia).
 * - Transiciones (TODAS atómicas con `updateMany` condicionado al estado de
 *   origen; `count === 0` → 409, nunca read-then-write sin condición):
 *     propuesto → confirmado   (accept, capitán del equipo side='rival')
 *     propuesto → rechazado    (reject, capitán del equipo side='rival')
 *     propuesto|confirmado → cancelado (DELETE, owner; idempotente)
 *   Terminales: rechazado, cancelado. No hay edición (PATCH eliminado).
 * - El rival se identifica SIEMPRE por `side` persistido, nunca deduciéndolo
 *   de la capitanía actual (evita escalada de authz).
 * - SCRUM-42: el owner NUNCA acepta/rechaza su propio partido (aunque sea
 *   capitán del rival); la capitanía y "ningún equipo archivado" se
 *   re-chequean DENTRO del `updateMany` de accept/reject; la membresía de
 *   capitán se bloquea (FOR UPDATE vía UPDATE no-op) en create y en
 *   accept/reject para que una degradación concurrente no se cuele.
 * - MVP SIN validación de solapamiento de horarios (SCRUM-24).
 */
export class MatchesService {
  /** Crea el partido y los 2 enlaces match_teams (con side) en UNA transacción. */
  async create(input: CreateMatchInput, userId: string): Promise<MatchDetailView> {
    // 1. Cancha
    const venue = await prisma.venue.findUnique({ where: { id: input.venueId } });
    if (!venue || venue.archived) {
      throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
    }
    // 2. Equipo proponente: existe/activo · soy miembro · soy capitán
    const proposer = await prisma.team.findUnique({ where: { id: input.proposerTeamId } });
    if (!proposer || proposer.archived) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    const proposerMembership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId: input.proposerTeamId, userId } },
    });
    if (!proposerMembership || proposerMembership.role !== 'capitan') {
      throw new ApiError(403, NOT_PROPOSER_CAPTAIN_MESSAGE);
    }
    // 3. Equipo rival: existe/activo (no se exige membresía)
    const rival = await prisma.team.findUnique({ where: { id: input.rivalTeamId } });
    if (!rival || rival.archived) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    // 4. Autopropuesta: no puedo capitanear también al rival
    const rivalMembership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId: input.rivalTeamId, userId } },
    });
    if (rivalMembership && rivalMembership.role === 'capitan') {
      throw new ApiError(400, MATCH_INVALID_MESSAGE, [{ field: 'rivalTeamId', message: SELF_PROPOSAL_MESSAGE }]);
    }
    // 5. Deporte coherente con ambos equipos y admitido por la cancha
    if (input.sport !== proposer.sport || input.sport !== rival.sport || !venue.sports.includes(input.sport)) {
      throw new ApiError(400, MATCH_INVALID_MESSAGE, [{ field: 'sport', message: SPORT_MISMATCH_MESSAGE }]);
    }

    const match = await prisma.$transaction(async (tx) => {
      // Re-verificación BAJO LOCK: si la capitanía cambió desde la lectura de
      // arriba → 403; si sigue, la fila queda bloqueada hasta el COMMIT y una
      // degradación concurrente espera (se serializa DESPUÉS de la propuesta).
      if (!(await lockCaptainMembership(tx, input.proposerTeamId, userId))) {
        throw new ApiError(403, NOT_PROPOSER_CAPTAIN_MESSAGE);
      }
      const created = await tx.match.create({
        data: {
          sport: input.sport,
          venueId: input.venueId,
          startAt: input.startAt,
          endAt: input.endAt,
          ownerId: userId,
          status: 'propuesto',
        },
      });
      await tx.matchTeam.create({
        data: { matchId: created.id, teamId: input.proposerTeamId, side: 'proponente' },
      });
      await tx.matchTeam.create({
        data: { matchId: created.id, teamId: input.rivalTeamId, side: 'rival' },
      });
      return created;
    });
    return this.getDetail(userId, match.id);
  }

  /**
   * Listado/bandeja paginado (SCRUM-39 §7). El filtro de participación se
   * resuelve EN SQL (relaciones en el `where`); `findMany` y `count` usan el
   * MISMO where. Orden total `startAt asc, id asc`.
   */
  async listMine(
    userId: string,
    query: ListMatchesQuery,
  ): Promise<{ matches: MatchSummaryView[]; total: number; limit: number; offset: number }> {
    const where = buildListWhere(userId, query);
    const [rows, total] = await Promise.all([
      prisma.match.findMany({
        where,
        include: MATCH_INCLUDE,
        orderBy: MATCH_LIST_ORDER,
        skip: query.offset,
        take: query.limit,
      }),
      prisma.match.count({ where }),
    ]);
    const teamIds = [...new Set(rows.flatMap((m) => m.teams.map((t) => t.teamId)))];
    const memberships = await this.membershipsIn(userId, teamIds);
    return {
      matches: rows.map((match) => toMatchSummary(match, toMatchViewer(match, userId, memberships))),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  /** Detalle para participantes; 404 plano si no existe O no participo. */
  async getDetail(userId: string, matchId: string, db: Db = prisma): Promise<MatchDetailView> {
    const { match, memberships } = await this.findParticipantMatch(userId, matchId, db);
    // SCRUM-42: sin email del owner (solo id + nombre).
    const owner = await db.user.findUnique({ where: { id: match.ownerId }, select: { id: true, nombre: true } });
    return toMatchDetail(match, owner, toMatchViewer(match, userId, memberships));
  }

  /**
   * Aceptar / rechazar (capitán ACTUAL del equipo side='rival', nunca el owner).
   * Pre-chequeos (respuestas claras): 404 (no existe / no participo) → 409
   * legado (sin side rival) → 403 (owner, o no soy capitán del rival).
   * Escritura en UNA interactive transaction:
   *   1. UPDATE no-op de mi membresía de capitán del rival (lock de fila): si
   *      ya no soy capitán → count 0; si lo soy, una degradación concurrente
   *      queda bloqueada hasta el COMMIT.
   *   2. `updateMany` condicionado a: status='propuesto', ownerId ≠ yo, soy
   *      capitán del equipo side='rival' y NINGÚN equipo archivado (un solo
   *      UPDATE … WHERE EXISTS/NOT EXISTS en Postgres).
   *   3. Relectura DENTRO de la transacción: la fila del partido sigue
   *      bloqueada por mi UPDATE, así que el 200 refleja el estado que escribió
   *      ESTA transición (un cancel concurrente espera y se aplica después).
   * Si no se escribió nada se relee para decidir: estado ≠ propuesto → 409 ·
   * equipo archivado → 409 · dejé de ser capitán → 403.
   */
  async respond(userId: string, matchId: string, decision: MatchDecision): Promise<MatchDetailView> {
    const { match, memberships } = await this.findParticipantMatch(userId, matchId);
    const rival = findTeamBySide(match, 'rival');
    if (!rival) {
      throw new ApiError(409, LEGACY_MATCH_MESSAGE);
    }
    if (match.ownerId === userId || !isRivalCaptain(match, memberships)) {
      throw new ApiError(403, NOT_RIVAL_CAPTAIN_MESSAGE);
    }
    const detail = await prisma.$transaction(async (tx) => {
      if (!(await lockCaptainMembership(tx, rival.teamId, userId))) {
        return null;
      }
      const { count } = await tx.match.updateMany({
        where: {
          id: matchId,
          status: 'propuesto',
          ownerId: { not: userId },
          teams: {
            some: { side: 'rival', team: { members: { some: { userId, role: 'capitan' } } } },
            none: { team: { archived: true } },
          },
        },
        data: { status: DECISION_TARGET_STATUS[decision] },
      });
      if (count === 0) {
        return null;
      }
      return this.getDetail(userId, matchId, tx);
    });
    if (detail) {
      return detail;
    }
    throw await this.explainRespondFailure(userId, matchId);
  }

  /** Relee el partido tras un accept/reject que no escribió y elige el error. */
  private async explainRespondFailure(userId: string, matchId: string): Promise<ApiError> {
    const current = await prisma.match.findUnique({ where: { id: matchId }, include: MATCH_INCLUDE });
    if (!current) {
      return new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
    }
    if (current.status !== 'propuesto') {
      return new ApiError(409, NOT_PENDING_MESSAGE);
    }
    if (current.teams.some((t) => t.team?.archived)) {
      return new ApiError(409, ARCHIVED_TEAM_MESSAGE);
    }
    const memberships = await this.membershipsIn(userId, current.teams.map((t) => t.teamId));
    if (current.ownerId === userId || !isRivalCaptain(current, memberships)) {
      return new ApiError(403, NOT_RIVAL_CAPTAIN_MESSAGE);
    }
    // Ninguna condición explica el count=0 al releer (cambió y volvió): fail-closed.
    return new ApiError(409, NOT_PENDING_MESSAGE);
  }

  /**
   * CANCELACIÓN SOFT e idempotente (solo owner): transición atómica desde
   * `propuesto|confirmado`. Si no actualizó nada se relee el estado:
   * `cancelado` → OK (idempotente, 204) · `rechazado` → 409.
   */
  async cancel(userId: string, matchId: string): Promise<void> {
    const { match } = await this.findParticipantMatch(userId, matchId);
    if (match.ownerId !== userId) {
      throw new ApiError(403, NOT_OWNER_MESSAGE);
    }
    const { count } = await prisma.match.updateMany({
      where: { id: matchId, status: { in: [...CANCELLABLE_STATUSES] } },
      data: { status: 'cancelado' },
    });
    if (count > 0) {
      return;
    }
    const current = await prisma.match.findUnique({ where: { id: matchId }, select: { status: true } });
    if (!current) {
      throw new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
    }
    if (current.status !== 'cancelado') {
      throw new ApiError(409, NOT_CANCELLABLE_MESSAGE);
    }
  }

  /**
   * 404 plano si no existe o no participo (owner o miembro, cualquier rol, de
   * un equipo del partido). Devuelve también mis membresías en esos equipos.
   */
  private async findParticipantMatch(
    userId: string,
    matchId: string,
    db: Db = prisma,
  ): Promise<{ match: MatchRow; memberships: ViewerMembershipRow[] }> {
    const match = await db.match.findUnique({ where: { id: matchId }, include: MATCH_INCLUDE });
    if (!match) {
      throw new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
    }
    const memberships = await this.membershipsIn(userId, match.teams.map((t) => t.teamId), db);
    if (match.ownerId !== userId && memberships.length === 0) {
      throw new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
    }
    return { match, memberships };
  }

  /** Mis membresías (teamId + rol) acotadas a los equipos dados. */
  private async membershipsIn(userId: string, teamIds: string[], db: Db = prisma): Promise<ViewerMembershipRow[]> {
    if (teamIds.length === 0) {
      return [];
    }
    const rows = await db.teamMember.findMany({
      where: { userId, teamId: { in: teamIds } },
      select: { teamId: true, role: true },
    });
    return rows.map((m) => ({ teamId: m.teamId, role: m.role }));
  }
}

/**
 * Bloquea (hasta el fin de la transacción) mi fila de membresía si sigo siendo
 * capitán del equipo: UPDATE no-op `role='capitan' → 'capitan'`. En Postgres
 * el UPDATE re-evalúa el WHERE sobre la última versión de la fila, así que una
 * degradación ya commiteada da count 0, y una concurrente queda en espera.
 * TeamMember no tiene @updatedAt: el no-op no altera datos visibles.
 */
async function lockCaptainMembership(tx: Db, teamId: string, userId: string): Promise<boolean> {
  const { count } = await tx.teamMember.updateMany({
    where: { teamId, userId, role: 'capitan' },
    data: { role: 'capitan' },
  });
  return count === 1;
}

/** `where` SQL del listado según scope + status (SCRUM-39 §7). */
export function buildListWhere(userId: string, query: Pick<ListMatchesQuery, 'scope' | 'status'>): Prisma.MatchWhereInput {
  const memberOfTeam: Prisma.TeamWhereInput = { members: { some: { userId } } };
  let scopeWhere: Prisma.MatchWhereInput;
  switch (query.scope) {
    case 'received':
      scopeWhere = { teams: { some: { side: 'rival', team: memberOfTeam } } };
      break;
    case 'sent':
      scopeWhere = { ownerId: userId };
      break;
    case 'all':
    default:
      scopeWhere = { OR: [{ ownerId: userId }, { teams: { some: { team: memberOfTeam } } }] };
      break;
  }
  if (query.status === null) {
    return scopeWhere;
  }
  return { AND: [scopeWhere, { status: query.status }] };
}
