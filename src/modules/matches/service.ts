import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { clock } from '../../utils/clock';
import { lockMatchForResult, lockMembershipShared, lockTeamsShared, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { notifyCallupsOnAccept } from '../callups/notifications';
import { notify, notifyTeamCaptain } from '../notifications/emitter';
import { containsOffensiveContent } from '../posts/profanity';
import {
  buildClosureView,
  captainSeatOf,
  closureError,
  isMatchClosed,
  isMatchFinished,
  MATCH_ALREADY_CLOSED_CODE,
  MATCH_ALREADY_CLOSED_MESSAGE,
  NOT_MATCH_CAPTAIN_MESSAGE,
  reportBlockedReason,
  reportsAgree,
  SAME_REPORTER_CODE,
  SAME_REPORTER_MESSAGE,
  toClosureView,
  type ClosureView,
  type ReportInput,
  type ReportRow,
} from './closure';
import { headToHeadSql, type HeadToHeadRow } from './headToHeadQuery';
import {
  canCancelMatch,
  cancelActorOf,
  findTeamBySide,
  isLateCancellation,
  isMatchResponseExpired,
  isRivalCaptain,
  type CancelActor,
  toMatchDetail,
  toMatchMessage,
  toMatchSummary,
  toMatchViewer,
  type MatchDetailView,
  type MatchRow,
  type MatchSummaryView,
  type ViewerMembershipRow,
} from './serialization';
import type { CreateMatchInput, HeadToHeadQuery, ListMatchesQuery, MatchStatus } from './validation';

export const MATCH_NOT_FOUND_MESSAGE = 'Partido no encontrado';
export const VENUE_NOT_FOUND_MESSAGE = 'Cancha no encontrada';
export const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
export const NOT_PROPOSER_CAPTAIN_MESSAGE = 'Solo el capitán puede proponer partidos';
export const NOT_RIVAL_CAPTAIN_MESSAGE = 'Solo el capitán del equipo rival puede aceptar o rechazar';
export const NOT_PENDING_MESSAGE = 'El partido ya no está pendiente de respuesta';
export const MATCH_DATE_PASSED_MESSAGE = 'El partido ya no se puede responder porque su fecha pasó';
export const LEGACY_MATCH_MESSAGE = 'El partido no tiene un equipo rival asignado';
export const ARCHIVED_TEAM_MESSAGE = 'Uno de los equipos está archivado';
export const NOT_CANCELLABLE_MESSAGE = 'El partido no se puede cancelar en este estado';
export const CAPTAINS_ONLY_CANCEL_MESSAGE = 'Solo los capitanes pueden cancelar el partido';
export const RIVAL_CANNOT_CANCEL_PROPOSED_MESSAGE =
  'Un partido propuesto lo cancela quien lo propuso; tú puedes rechazarlo';
export const MATCH_STARTED_MESSAGE = 'El partido ya empezó y no se puede cancelar';
export const SELF_PROPOSAL_MESSAGE = 'No puedes proponer un partido a un equipo que capitaneas';
/** SCRUM-233: mismo código que el muro (`errors[0].code`); el texto es propio del desafío. */
export const OFFENSIVE_CONTENT_CODE = 'OFFENSIVE_CONTENT';
export const MESSAGE_OFFENSIVE_MESSAGE = 'Ese mensaje no se puede enviar. Escríbelo con respeto, sin insultos.';

/** 422 OFFENSIVE_CONTENT, sin decir qué palabra gatilló el bloqueo. */
function assertMessageNotOffensive(message: string | null): void {
  if (message !== null && containsOffensiveContent(message)) {
    throw new ApiError(422, MESSAGE_OFFENSIVE_MESSAGE, [
      { field: 'message', code: OFFENSIVE_CONTENT_CODE, message: MESSAGE_OFFENSIVE_MESSAGE },
    ]);
  }
}
export const SLOT_TAKEN_MESSAGE = 'La cancha ya tiene un partido confirmado en ese horario';
export const SPORT_MISMATCH_MESSAGE =
  'El deporte debe coincidir con el de ambos equipos y estar admitido por la cancha';
export const HEAD_TO_HEAD_FORBIDDEN_MESSAGE = 'Solo los miembros de uno de los dos equipos pueden ver su historial';
const MATCH_INVALID_MESSAGE = 'Datos de partido inválidos';

/** Columnas del reporte que usa la lógica de cierre (nunca más que esto). */
const REPORT_SELECT = { teamId: true, notPlayed: true, home: true, away: true, reportedById: true } as const;

/**
 * SCRUM-192 · avisos del cierre (RESULT_*), DENTRO de la transacción de
 * `reportResult`. "Ambos capitanes salvo el actor" = el capitán ACTUAL del
 * rival: el de mi equipo es necesariamente el actor (tenemos bloqueada su
 * membresía de capitán y el índice único parcial admite uno solo).
 * Locks: `notifyTeamCaptain` lee la capitanía SIN lock y el INSERT solo toma
 * `FOR KEY SHARE` por sus FKs: del partido (ya lo tenemos con
 * `FOR NO KEY UPDATE`) y de los usuarios (en `users` nadie toma `FOR UPDATE`).
 * `teamId` va en `null` A PROPÓSITO: la FK hacia "Team" tomaría `FOR KEY SHARE`
 * del equipo, que choca con el `FOR UPDATE` de archivar/editar; si ese mismo
 * capitán archiva mientras reporta, archivar espera su membresía (que tenemos)
 * y nosotros su equipo → deadlock. Los nombres de los equipos ya viajan en
 * `match` (serialization.ts).
 */
async function notifyResult(
  tx: Prisma.TransactionClient,
  rivalTeamId: string,
  type: 'RESULT_PENDING' | 'RESULT_CONFIRMED' | 'RESULT_DISPUTED',
  actorId: string,
  matchId: string,
): Promise<void> {
  await notifyTeamCaptain(tx, rivalTeamId, { type, actorId, matchId, teamId: null });
}

/** Respuesta del capitán rival a una propuesta. */
export type MatchDecision = 'accept' | 'reject';

const DECISION_TARGET_STATUS: Record<MatchDecision, MatchStatus> = {
  accept: 'confirmado',
  reject: 'rechazado',
};

/** Cliente de lectura/escritura: el singleton o el `tx` de una interactive transaction. */
type Db = Prisma.TransactionClient;

/**
 * Include estándar de lectura: cancha (con su comuna, SCRUM-123) + enlaces
 * match_teams con su equipo. La comuna sale en el mismo include: sin N+1.
 */
const MATCH_INCLUDE = { venue: { include: { comuna: true } }, teams: { include: { team: true } } } as const;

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
 *     confirmado → cancelado   (DELETE, capitán del rival; SCRUM-19)
 *   SCRUM-19: nadie cancela desde la hora de inicio; el cancel deja registro
 *   (cancelledAt, cancelledById, lateCancellation).
 *   Terminales: rechazado, cancelado. No hay edición (PATCH eliminado).
 * - El rival se identifica SIEMPRE por `side` persistido, nunca deduciéndolo
 *   de la capitanía actual (evita escalada de authz).
 * - SCRUM-42: el owner NUNCA acepta/rechaza su propio partido (aunque sea
 *   capitán del rival); la capitanía y "ningún equipo archivado" se
 *   re-chequean DENTRO del `updateMany` de accept/reject; la membresía de
 *   capitán se bloquea (FOR UPDATE vía UPDATE no-op) en create y en
 *   accept/reject para que una degradación concurrente no se cuele.
 * - SCRUM-43: create y accept/reject toman `FOR SHARE` sobre las filas de
 *   AMBOS equipos al abrir la transacción (archivar toma `FOR UPDATE`), y
 *   re-chequean `archived` bajo ese lock: un archivado concurrente queda
 *   serializado antes o después, nunca en el medio (ver src/utils/dbLocks.ts).
 * - SCRUM-24 (R2, aviso temprano): proponer en un horario que se cruza con un
 *   partido CONFIRMADO de la misma cancha → 409 sin crear nada. Cruce =
 *   existente.startAt < nuevo.endAt AND existente.endAt > nuevo.startAt
 *   (bloques contiguos no se cruzan). Es aviso, no garantía: la exclusión
 *   real al aceptar va en SCRUM-18.
 * - SCRUM-18 (R1, garantía): la exclusion constraint `matches_venue_no_overlap`
 *   impide en la BASE dos confirmados solapados en la misma cancha. El accept
 *   toma la cancha en el MISMO `updateMany` condicional de `respond()`; si
 *   choca, Postgres aborta la transacción (rollback: el partido sigue
 *   `propuesto`) y `mapPrismaError` responde 409 `VENUE_SLOT_TAKEN_MESSAGE`.
 *   No hay "leer y chequear" del horario en Node.
 * - SCRUM-197 (cierre): un partido `confirmado` cuya hora de término pasó se
 *   cierra cuando los reportes de los DOS capitanes coinciden. `status` no
 *   cambia; el cierre vive en `closureStatus` ('jugado' | 'no_jugado'),
 *   `resultHome/resultAway` y `closedAt`. Ver `reportResult()` y closure.ts.
 *   Un partido cerrado es terminal: no se vuelve a reportar ni se cancela.
 */
export class MatchesService {
  /** Crea el partido y los 2 enlaces match_teams (con side) en UNA transacción. */
  async create(input: CreateMatchInput, userId: string): Promise<MatchDetailView> {
    // 0. SCRUM-233: el mensaje pasa por el MISMO filtro que el muro. Función pura
    //    del body: se evalúa antes de leer nada (400 → 422 → autorización).
    assertMessageNotOffensive(input.message);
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
    // 6. SCRUM-24: horario ocupado por un confirmado en esta cancha → 409.
    //    Consulta indexada (matches_venueId_startAt_idx); fuera de la
    //    transacción a propósito: es aviso, la garantía es SCRUM-18.
    const clash = await prisma.match.findFirst({
      where: {
        venueId: input.venueId,
        status: 'confirmado',
        startAt: { lt: input.endAt },
        endAt: { gt: input.startAt },
      },
      select: { id: true },
    });
    if (clash) {
      throw new ApiError(409, SLOT_TAKEN_MESSAGE);
    }

    const match = await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      // SCRUM-43: equipos bloqueados (FOR SHARE) y `archived` re-chequeado:
      // un archivado concurrente se serializa antes (→ 404) o después (y
      // entonces cancela esta propuesta, que ya ve commiteada).
      const lockedTeams = await lockTeamsShared(tx, [input.proposerTeamId, input.rivalTeamId]);
      const activeTeams = lockedTeams.filter((team) => !team.archived).length;
      if (activeTeams !== 2) {
        throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
      }
      // Re-verificación BAJO LOCK: si la capitanía cambió desde la lectura de
      // arriba → 403; si sigue, la fila queda bloqueada hasta el COMMIT y una
      // degradación concurrente espera (se serializa DESPUÉS de la propuesta).
      if (!(await lockCaptainMembership(tx, input.proposerTeamId, userId))) {
        throw new ApiError(403, NOT_PROPOSER_CAPTAIN_MESSAGE);
      }
      // SCRUM-43: autopropuesta re-chequeada bajo lock de mi membresía en el
      // rival (si existe): una transferencia que me haga capitán del rival
      // espera, o ya commiteada se lee acá.
      const lockedRivalMembership = await lockMembershipShared(tx, input.rivalTeamId, userId);
      if (lockedRivalMembership?.role === 'capitan') {
        throw new ApiError(400, MATCH_INVALID_MESSAGE, [{ field: 'rivalTeamId', message: SELF_PROPOSAL_MESSAGE }]);
      }
      const created = await tx.match.create({
        data: {
          sport: input.sport,
          venueId: input.venueId,
          startAt: input.startAt,
          endAt: input.endAt,
          ownerId: userId,
          status: 'propuesto',
          message: input.message,
        },
      });
      await tx.matchTeam.create({
        data: { matchId: created.id, teamId: input.proposerTeamId, side: 'proponente' },
      });
      await tx.matchTeam.create({
        data: { matchId: created.id, teamId: input.rivalTeamId, side: 'rival' },
      });
      // SCRUM-195: aviso al capitán rival, en ESTA transacción (se confirma o se deshace con la propuesta).
      await notifyTeamCaptain(tx, input.rivalTeamId, {
        type: 'CHALLENGE_RECEIVED',
        actorId: userId,
        matchId: created.id,
        teamId: input.proposerTeamId,
      });
      return created;
    }, TX_OPTIONS);
    return this.getDetail(userId, match.id);
  }

  /**
   * Listado/bandeja paginado (SCRUM-39 §7). El filtro de participación se
   * resuelve EN SQL (relaciones en el `where`); `findMany` y `count` usan el
   * MISMO where. Orden total `startAt asc, id asc` (contrato, con o sin `from`).
   */
  async listMine(
    userId: string,
    query: ListMatchesQuery,
  ): Promise<{ matches: MatchSummaryView[]; total: number; limit: number; offset: number }> {
    const where = buildListWhere(userId, query, clock.now());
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
    const now = clock.now();
    // SCRUM-199: `closure` por ítem, como en el detalle. Los reportes se leen SOLO
    // de los partidos donde quien consulta es capitán y que ya admiten cierre, y
    // en UNA consulta para toda la página (sin N+1).
    const seats = new Map(rows.map((match) => [match.id, captainSeatOf(match, memberships)]));
    const reportable = rows
      .filter((match) => seats.get(match.id) !== null && match.status === 'confirmado' && isMatchFinished(match.endAt, now))
      .map((match) => match.id);
    const reportRows =
      reportable.length > 0
        ? await prisma.matchResultReport.findMany({
            where: { matchId: { in: reportable } },
            select: { ...REPORT_SELECT, matchId: true },
          })
        : [];
    const reportsByMatch = new Map<string, ReportRow[]>();
    for (const report of reportRows) {
      reportsByMatch.set(report.matchId, [...(reportsByMatch.get(report.matchId) ?? []), report]);
    }
    return {
      matches: rows.map((match) =>
        toMatchSummary(
          match,
          toMatchViewer(match, userId, memberships, now),
          toClosureView(match, seats.get(match.id) ?? null, reportsByMatch.get(match.id) ?? [], now),
          toMatchMessage(match, userId, memberships),
        ),
      ),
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
    const now = clock.now();
    // SCRUM-197: los reportes se leen SOLO si quien consulta es capitán de uno de
    // los dos equipos y el partido ya admite cierre (un no capitán nunca los ve).
    const seat = captainSeatOf(match, memberships);
    const reports: ReportRow[] =
      seat !== null && match.status === 'confirmado' && isMatchFinished(match.endAt, now)
        ? await db.matchResultReport.findMany({ where: { matchId }, select: REPORT_SELECT })
        : [];
    return toMatchDetail(
      match,
      owner,
      toMatchViewer(match, userId, memberships, now),
      toClosureView(match, seat, reports, now),
      toMatchMessage(match, userId, memberships),
    );
  }

  /**
   * CARGAR / CORREGIR EL RESULTADO (SCRUM-197, match-path + security).
   * Quién: el CAPITÁN ACTUAL de uno de los dos equipos (por `side` persistido).
   * Cuándo: partido `confirmado`, sin cerrar, con `endAt <= now`.
   * Pre-chequeos sin lock (respuestas claras): 404 (no existe / no participo) →
   * 403 (no soy capitán de ninguno) → 409 MATCH_NOT_CONFIRMED →
   * 409 MATCH_ALREADY_CLOSED → 409 MATCH_NOT_FINISHED.
   * Escritura en UNA interactive transaction (orden global de locks:
   * TeamMember → matches; ver src/utils/dbLocks.ts):
   *   1. Lock de MI membresía de capitán (UPDATE no-op, como accept/cancel):
   *      si me destituyeron → 403; una destitución concurrente espera al COMMIT.
   *   2. Lock de la fila del partido (FOR NO KEY UPDATE) y relectura de su
   *      estado bajo lock (`endAt` es inmutable: vale el leído antes). El
   *      `now` se toma DESPUÉS de los locks. Los dos
   *      capitanes quedan en fila: el segundo ve el reporte del primero.
   *   3. Regla anti autoconfirmación: si el reporte del otro equipo lo cargué
   *      yo (cambié de equipo o capitaneo los dos) → 403 SAME_REPORTER. Un
   *      resultado siempre lleva la firma de dos personas distintas.
   *   4. Upsert de MI reporte (PK matchId+teamId: uno por partido y por equipo).
   *   5. Si los dos reportes coinciden → `updateMany` CONDICIONAL del partido
   *      (`status='confirmado'`, `closureStatus IS NULL`, `endAt <= now`). Si no
   *      escribe exactamente 1 fila → 409 y ROLLBACK (mi reporte tampoco queda).
   *   Todo o nada: reporte y cierre se confirman juntos.
   * Si difieren no se persiste ningún estado: "en disputa" = dos reportes sin
   * cierre, y cualquiera puede corregir el suyo.
   * Un equipo archivado NO impide cerrar: el partido ya se jugó y archivar no
   * toca los confirmados pasados (teams/service.ts), así que no se toman locks
   * de Team.
   * SCRUM-192 · avisos al capitán rival, en ESTA transacción (ver `notifyResult`):
   * primer reporte → RESULT_PENDING · reportes distintos → RESULT_DISPUTED ·
   * cierre como jugado → RESULT_CONFIRMED · cierre como "no se jugó" → ninguno.
   */
  async reportResult(userId: string, matchId: string, input: ReportInput): Promise<{ closure: ClosureView }> {
    const { match, memberships } = await this.findParticipantMatch(userId, matchId);
    const seat = captainSeatOf(match, memberships);
    if (seat === null) {
      throw new ApiError(403, NOT_MATCH_CAPTAIN_MESSAGE);
    }
    const blocked = reportBlockedReason(match, clock.now());
    if (blocked) {
      throw blocked;
    }

    const closure = await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      if (!(await lockCaptainMembership(tx, seat.myTeamId, userId))) {
        throw new ApiError(403, NOT_MATCH_CAPTAIN_MESSAGE);
      }
      const locked = await lockMatchForResult(tx, matchId);
      if (!locked) {
        throw new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
      }
      // El instante se toma DESPUÉS de los locks; el estado es el de la fila bloqueada.
      const now = clock.now();
      const blockedNow = reportBlockedReason({ ...locked, endAt: match.endAt }, now);
      if (blockedNow) {
        throw blockedNow;
      }
      // Bajo el lock del partido nadie más escribe reportes de ESTE partido.
      const rivalReport = await tx.matchResultReport.findUnique({
        where: { matchId_teamId: { matchId, teamId: seat.rivalTeamId } },
        select: REPORT_SELECT,
      });
      if (rivalReport && rivalReport.reportedById === userId) {
        throw new ApiError(403, SAME_REPORTER_MESSAGE, [
          { field: 'match', code: SAME_REPORTER_CODE, message: SAME_REPORTER_MESSAGE },
        ]);
      }
      // SCRUM-192 (RESULT_PENDING): ¿es mi PRIMER reporte? Lectura simple bajo el lock del partido
      // (nadie más escribe reportes de este partido); solo hace falta si el rival no reportó.
      const isFirstReport =
        !rivalReport &&
        (await tx.matchResultReport.findUnique({
          where: { matchId_teamId: { matchId, teamId: seat.myTeamId } },
          select: { teamId: true },
        })) === null;
      const score = input.notPlayed ? { home: null, away: null } : { home: input.home, away: input.away };
      const myReport = await tx.matchResultReport.upsert({
        where: { matchId_teamId: { matchId, teamId: seat.myTeamId } },
        create: { matchId, teamId: seat.myTeamId, reportedById: userId, notPlayed: input.notPlayed, ...score },
        update: { reportedById: userId, notPlayed: input.notPlayed, ...score },
        select: REPORT_SELECT,
      });

      let closed: Pick<MatchRow, 'closureStatus' | 'resultHome' | 'resultAway' | 'closedAt'> = {};
      if (rivalReport && reportsAgree(myReport, rivalReport)) {
        closed = input.notPlayed
          ? { closureStatus: 'no_jugado', resultHome: null, resultAway: null, closedAt: now }
          : { closureStatus: 'jugado', resultHome: input.home, resultAway: input.away, closedAt: now };
        const { count } = await tx.match.updateMany({
          where: { id: matchId, status: 'confirmado', closureStatus: null, endAt: { lte: now } },
          data: closed,
        });
        if (count !== 1) {
          // Con la fila bloqueada no debería pasar; fail-closed (rollback de todo).
          throw closureError(MATCH_ALREADY_CLOSED_CODE, MATCH_ALREADY_CLOSED_MESSAGE);
        }
        if (!input.notPlayed) {
          // Cerrado como jugado → RESULT_CONFIRMED. Partido cerrado como "no se jugó" → sin aviso:
          // no hay cartel ni marcador que mostrar y el rival fue quien lo propuso primero.
          await notifyResult(tx, seat.rivalTeamId, 'RESULT_CONFIRMED', userId, matchId);
        }
      } else if (rivalReport) {
        // Los dos reportes quedaron distintos (también al corregir y seguir distintos).
        await notifyResult(tx, seat.rivalTeamId, 'RESULT_DISPUTED', userId, matchId);
      } else if (isFirstReport) {
        // Primer reporte del partido: al rival le falta cargar el suyo. Una corrección antes de
        // que el rival reporte no repite el aviso.
        await notifyResult(tx, seat.rivalTeamId, 'RESULT_PENDING', userId, matchId);
      }
      // RESULT_PENDING al TERMINAR el partido sin que nadie haya cargado no se emite: no hay una
      // escritura que lo origine. Lo cubre la tarjeta "Falta el resultado" del muro (SCRUM-199).
      const reports: ReportRow[] = rivalReport ? [myReport, rivalReport] : [myReport];
      return buildClosureView(closed, seat, reports);
    }, TX_OPTIONS);
    return { closure };
  }

  /**
   * HISTORIAL CARA A CARA (SCRUM-197, AC-6): victorias de cada equipo, empates
   * y jugados, SOLO con partidos cerrados como jugado. Una consulta de
   * agregación por índices (ver headToHeadQuery.ts).
   * Autorización: el usuario debe ser miembro (cualquier rol) de teamA o de
   * teamB; si no → 403, también cuando alguno de los equipos no existe (no se
   * revela la existencia). Un equipo archivado conserva su historial.
   */
  async headToHead(userId: string, query: HeadToHeadQuery): Promise<HeadToHeadRow> {
    const memberships = await this.membershipsIn(userId, [query.teamA, query.teamB]);
    if (memberships.length === 0) {
      throw new ApiError(403, HEAD_TO_HEAD_FORBIDDEN_MESSAGE);
    }
    const rows = await prisma.$queryRaw<HeadToHeadRow[]>(headToHeadSql(query.teamA, query.teamB));
    const row = rows[0];
    // COUNT sin GROUP BY devuelve siempre una fila; el `?? 0` es defensivo.
    return {
      teamAWins: row?.teamAWins ?? 0,
      teamBWins: row?.teamBWins ?? 0,
      draws: row?.draws ?? 0,
      played: row?.played ?? 0,
    };
  }

  /**
   * Aceptar / rechazar (capitán ACTUAL del equipo side='rival', nunca el owner).
   * Pre-chequeos (respuestas claras): 404 (no existe / no participo) → 409
   * legado (sin side rival) → 403 (owner, o no soy capitán del rival).
   * Escritura en UNA interactive transaction:
   *   0. (SCRUM-43) FOR SHARE sobre las filas de ambos equipos; si alguno ya
   *      está archivado → no se escribe (409 al releer).
   *   1. UPDATE no-op de mi membresía de capitán del rival (lock de fila): si
   *      ya no soy capitán → count 0; si lo soy, una degradación concurrente
   *      queda bloqueada hasta el COMMIT.
   *   2. `updateMany` condicionado a: status='propuesto', startAt > now
   *      (SCRUM-95, `now` leído tras los locks), ownerId ≠ yo, soy capitán del
   *      equipo side='rival' y NINGÚN equipo archivado (un solo
   *      UPDATE … WHERE EXISTS/NOT EXISTS en Postgres).
   *   3. Relectura DENTRO de la transacción: la fila del partido sigue
   *      bloqueada por mi UPDATE, así que el 200 refleja el estado que escribió
   *      ESTA transición (un cancel concurrente espera y se aplica después).
   * Si no se escribió nada se relee para decidir: estado ≠ propuesto → 409 ·
   * equipo archivado → 409 · dejé de ser capitán → 403 · fecha pasada → 409.
   * SCRUM-18: si el UPDATE a `confirmado` viola `matches_venue_no_overlap`
   * (otro confirmado solapado en la cancha), el error sale de `$transaction`
   * con rollback y el errorHandler lo traduce a 409 (src/utils/prismaErrors.ts).
   * Como la constraint solo se evalúa si el UPDATE escribe, la autorización y
   * la fecha (SCRUM-95) siempre se juzgan antes que el horario.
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
    // Instante con el que se juzga la fecha; se renueva tras tomar los locks.
    let writeNow = clock.now();
    const detail = await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      // SCRUM-43: FOR SHARE sobre ambos equipos ANTES de escribir. Un archivado
      // en curso (FOR UPDATE) termina primero y esta transición ve el partido
      // ya cancelado; uno posterior espera a este COMMIT y ve el confirmado.
      const lockedTeams = await lockTeamsShared(tx, (match.teams ?? []).map((t) => t.teamId));
      if (lockedTeams.some((team) => team.archived)) {
        return null;
      }
      if (!(await lockCaptainMembership(tx, rival.teamId, userId))) {
        return null;
      }
      // SCRUM-95: el instante se toma DESPUÉS de los locks (una espera no
      // cuela una respuesta vencida) y va en el MISMO UPDATE condicional.
      writeNow = clock.now();
      const { count } = await tx.match.updateMany({
        where: {
          id: matchId,
          status: 'propuesto',
          ...notStartedWhere(writeNow),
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
      // SCRUM-195: aviso a quien propuso (el owner; nunca es quien responde), en ESTA transacción.
      await notify(tx, {
        userId: match.ownerId,
        type: decision === 'accept' ? 'CHALLENGE_ACCEPTED' : 'CHALLENGE_DECLINED',
        actorId: userId,
        matchId,
        teamId: rival.teamId,
      });
      if (decision === 'accept') {
        // SCRUM-226: las convocatorias armadas con el partido `propuesto` avisan recién ahora
        // (MATCH_CALLUP a cada convocado). Solo lecturas sin lock y un INSERT: ningún lock nuevo.
        await notifyCallupsOnAccept(tx, matchId, userId);
      }
      return this.getDetail(userId, matchId, tx);
    }, TX_OPTIONS);
    if (detail) {
      return detail;
    }
    throw await this.explainRespondFailure(userId, matchId, writeNow);
  }

  /**
   * Relee el partido tras un accept/reject que no escribió y elige el error.
   * `writeNow` es el instante que usó la escritura condicional (o el de
   * entrada si no se llegó a escribir): la fecha vencida se juzga contra ESE
   * instante, no contra uno posterior.
   */
  private async explainRespondFailure(userId: string, matchId: string, writeNow: Date): Promise<ApiError> {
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
    // SCRUM-95: después del 403 (autorización primero) y del "no pendiente".
    if (isMatchResponseExpired(current.startAt, writeNow)) {
      return new ApiError(409, MATCH_DATE_PASSED_MESSAGE);
    }
    // Ninguna condición explica el count=0 al releer (cambió y volvió): fail-closed.
    return new ApiError(409, NOT_PENDING_MESSAGE);
  }

  /**
   * CANCELACIÓN SOFT e idempotente (SCRUM-19, match-path). Quién y cuándo:
   *   owner                    → propuesto | confirmado
   *   capitán actual del rival → confirmado (un propuesto lo rechaza)
   *   nadie desde la hora de inicio (`now ≥ startAt` → 409).
   * Orden de chequeos: 404 (no participo) → 403 (ni owner ni capitán del
   * rival) → `cancelado` → 204 SIN escribir (idempotente, aun después del
   * inicio, sin pisar el registro) → 403 rival sobre propuesto → 409
   * rechazado → 409 ya empezó → escritura.
   * Escritura en UNA interactive transaction, sin leer-chequear-escribir:
   *   - capitán del rival: lock de su membresía de capitán (UPDATE no-op, como
   *     accept/reject) y la capitanía se re-chequea dentro del `updateMany`;
   *   - `now` se toma DESPUÉS de los locks y va en el `where` (`startAt > now`);
   *   - un `updateMany` por estado de origen, primero `propuesto` (solo owner)
   *     y después `confirmado`. Así `lateCancellation` se calcula para el estado
   *     que la sentencia efectivamente cambió: si un accept concurrente
   *     confirma el partido entre medio, el UPDATE de `propuesto` no escribe y
   *     el de `confirmado` lo cancela con el flag correcto (los estados solo
   *     avanzan propuesto → confirmado → cancelado, nunca vuelven).
   *   `startAt` es inmutable (SCRUM-39 quitó el PATCH): usar el leído es seguro.
   * SCRUM-197: un partido CERRADO (con resultado) no se cancela → 409
   * MATCH_ALREADY_CLOSED. El `where` exige además `closureStatus IS NULL`, y el
   * CHECK matches_closure_check lo impide en la base por cualquier camino.
   * El horario se libera solo: `matches_venue_no_overlap` (SCRUM-18) aplica
   * únicamente a `status = 'confirmado'`.
   * `count === 0` → relectura para elegir la respuesta (explainCancelFailure).
   */
  async cancel(userId: string, matchId: string): Promise<void> {
    const { match, memberships } = await this.findParticipantMatch(userId, matchId);
    const actor = cancelActorOf(match, userId, memberships);
    if (actor === null) {
      throw new ApiError(403, CAPTAINS_ONLY_CANCEL_MESSAGE);
    }
    if (match.status === 'cancelado') {
      return;
    }
    const blocked = cancelBlockedReason(match, actor, clock.now());
    if (blocked) {
      throw blocked;
    }

    let writeNow = clock.now();
    const written = await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const actorWhere: Prisma.MatchWhereInput = { ownerId: userId };
      if (actor === 'rivalCaptain') {
        const rival = findTeamBySide(match, 'rival');
        if (!rival || !(await lockCaptainMembership(tx, rival.teamId, userId))) {
          return false;
        }
        actorWhere.ownerId = { not: userId };
        actorWhere.teams = { some: { side: 'rival', team: { members: { some: { userId, role: 'capitan' } } } } };
      }
      // El instante se toma DESPUÉS de los locks y va en el MISMO UPDATE.
      writeNow = clock.now();
      const fromStatuses: MatchStatus[] = actor === 'owner' ? ['propuesto', 'confirmado'] : ['confirmado'];
      for (const fromStatus of fromStatuses) {
        const { count } = await tx.match.updateMany({
          where: { id: matchId, status: fromStatus, closureStatus: null, ...notStartedWhere(writeNow), ...actorWhere },
          data: {
            status: 'cancelado',
            cancelledAt: writeNow,
            cancelledById: userId,
            lateCancellation: isLateCancellation(fromStatus, match.startAt, writeNow),
          },
        });
        if (count > 0) {
          return true;
        }
      }
      return false;
    }, TX_OPTIONS);
    if (written) {
      return;
    }
    const failure = await this.explainCancelFailure(userId, matchId, writeNow);
    if (failure) {
      throw failure;
    }
  }

  /**
   * Relee el partido tras un cancel que no escribió. `null` = ya está
   * cancelado (otro llegó primero) → 204 idempotente, sin pisar su registro.
   * `writeNow` es el instante que usó la escritura condicional.
   */
  private async explainCancelFailure(userId: string, matchId: string, writeNow: Date): Promise<ApiError | null> {
    const current = await prisma.match.findUnique({ where: { id: matchId }, include: MATCH_INCLUDE });
    if (!current) {
      return new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
    }
    if (current.status === 'cancelado') {
      return null;
    }
    const memberships = await this.membershipsIn(userId, current.teams.map((t) => t.teamId));
    const actor = cancelActorOf(current, userId, memberships);
    if (actor === null) {
      return new ApiError(403, CAPTAINS_ONLY_CANCEL_MESSAGE);
    }
    const reason = cancelBlockedReason(current, actor, writeNow);
    // Ninguna condición explica el count=0 al releer: fail-closed.
    return reason ?? new ApiError(409, NOT_CANCELLABLE_MESSAGE);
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

/**
 * SCRUM-19: por qué no se puede cancelar un partido NO cancelado, en el orden
 * del contrato: 403 rival sobre propuesto → 409 estado → 409 ya empezó.
 * `null` ⇔ `canCancelMatch` (la regla de `viewer.canCancel`) es true.
 */
function cancelBlockedReason(match: MatchRow, actor: CancelActor, now: Date): ApiError | null {
  if (actor === 'rivalCaptain' && match.status === 'propuesto') {
    return new ApiError(403, RIVAL_CANNOT_CANCEL_PROPOSED_MESSAGE);
  }
  if (match.status !== 'propuesto' && match.status !== 'confirmado') {
    return new ApiError(409, NOT_CANCELLABLE_MESSAGE);
  }
  if (isMatchClosed(match)) {
    // SCRUM-197: un partido cerrado no se cancela (antes que "ya empezó": es la causa real).
    return closureError(MATCH_ALREADY_CLOSED_CODE, MATCH_ALREADY_CLOSED_MESSAGE);
  }
  if (isMatchResponseExpired(match.startAt, now)) {
    return new ApiError(409, MATCH_STARTED_MESSAGE);
  }
  return canCancelMatch(match, actor, now) ? null : new ApiError(409, NOT_CANCELLABLE_MESSAGE);
}

/**
 * SCRUM-95: condición "el partido aún no empieza" para escrituras
 * condicionales (`startAt > now`, estricto: `startAt == now` ya no se
 * responde). Contraparte SQL de `isMatchResponseExpired`; reutilizable por
 * SCRUM-19 en el cancel.
 */
export function notStartedWhere(now: Date): Pick<Prisma.MatchWhereInput, 'startAt'> {
  return { startAt: { gt: now } };
}

/**
 * `where` SQL del listado según scope + status (SCRUM-39 §7) y, desde SCRUM-175,
 * `from` (`startAt >= from`, inclusivo). Sin `from` el resultado es idéntico al previo.
 * SCRUM-197: `pendingResult` agrega (con AND, combinable con lo demás) "falta
 * el resultado": confirmado, sin cerrar, con `endAt <= now` y donde el usuario
 * es CAPITÁN de uno de los dos equipos con lado (los legados quedan fuera).
 * Incluye los que ya reporté y esperan al rival: siguen sin cerrar.
 */
export function buildListWhere(
  userId: string,
  query: Pick<ListMatchesQuery, 'scope' | 'status' | 'from' | 'pendingResult'>,
  now: Date = clock.now(),
): Prisma.MatchWhereInput {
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
  const filters: Prisma.MatchWhereInput[] = [];
  if (query.status !== null) {
    filters.push({ status: query.status });
  }
  if (query.from !== undefined) {
    filters.push({ startAt: { gte: query.from } });
  }
  if (query.pendingResult === true) {
    filters.push({
      status: 'confirmado',
      closureStatus: null,
      endAt: { lte: now },
      teams: {
        some: { side: { in: ['proponente', 'rival'] }, team: { members: { some: { userId, role: 'capitan' } } } },
      },
    });
  }
  if (filters.length === 0) {
    return scopeWhere;
  }
  return { AND: [scopeWhere, ...filters] };
}
