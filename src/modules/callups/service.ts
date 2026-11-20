import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { clock } from '../../utils/clock';
import { lockCaptainMembership, lockMatchShared, lockMembershipShared, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { notifyMany, notifyTeamCaptain } from '../notifications/emitter';
import { matchNotFound, resolveTeamSeat, type TeamSeat } from './seat';
import {
  callupClosedError,
  callupError,
  isCallupClosed,
  NOT_A_MEMBER_CODE,
  NOT_A_MEMBER_MESSAGE,
  NOT_CONVENED_CODE,
  NOT_CONVENED_MESSAGE,
  NOT_TEAM_CAPTAIN_MESSAGE,
  toCallupView,
  type CallupView,
} from './serialization';
import type { CallupResponseInput, SaveCallupInput } from './validation';

/** Cliente de lectura/escritura: el singleton o el `tx` de una interactive transaction. */
type Db = Prisma.TransactionClient;

/**
 * Convocatoria del partido (SCRUM-226, match-path; CONTRATO de gestión deportiva §4).
 *
 * Autorización (las tres rutas): la de `resolveTeamSeat` (./seat.ts). Solo
 * miembros ACTUALES de uno de los dos equipos; cada equipo ve y edita SOLO su
 * convocatoria; el resto recibe el mismo 404 que un partido inexistente; quien
 * integra los dos equipos debe enviar `teamId` (400 `TEAM_REQUIRED`).
 *
 * Escrituras: UNA interactive transaction con `lock_timeout` (55P03 → 503) y
 * este orden de locks (src/utils/dbLocks.ts): TeamMember → matches → match_callups.
 * NO se toman locks de Team ni se inserta nada con FK a "Team" (lección de
 * SCRUM-192): las FKs de match_callups van a match_teams y a TeamMember, y los
 * avisos llevan `teamId: null`. Con eso, guardar o responder nunca espera a un
 * equipo bloqueado por archivar/editar, y no hay ciclo posible con aceptar,
 * rechazar, cancelar, quitar a un miembro, transferir la capitanía ni archivar.
 */
export class CallupsService {
  /** GET: la convocatoria de MI equipo (sin convocatoria guardada → `players: []`). */
  async get(userId: string, matchId: string, teamId: string | null): Promise<CallupView> {
    const seat = await resolveTeamSeat(userId, matchId, teamId);
    return this.buildView(prisma, seat, userId, isCallupClosed(seat, clock.now()));
  }

  /**
   * PUT: el capitán ACTUAL reemplaza la lista de su equipo.
   * Pre-chequeos sin lock (respuestas claras): 404 → 400 TEAM_REQUIRED → 403 (no
   * soy capitán) → 409 CALLUP_CLOSED. Después, en la transacción:
   *   1. Lock de MI membresía de capitán (UPDATE no-op). Ya no soy capitán → 403
   *      (o 404 si dejé el equipo). Una transferencia o mi expulsión concurrentes
   *      esperan al COMMIT; y como quitar a un miembro también toma este lock,
   *      nadie sale del equipo mientras guardo.
   *   2. FOR SHARE de la fila del partido y su estado VIGENTE; el `now` se toma
   *      después de los locks. Fuera de la ventana → 409 CALLUP_CLOSED.
   *   3. Todos los `userId` son miembros ACTUALES del equipo → si no, 422
   *      NOT_A_MEMBER sin escribir nada.
   *   4. Diferencia contra lo guardado, EN SITIO: se borra a quien sale, se
   *      cambia el rol de quien sigue (su respuesta NO se toca: esta transacción
   *      nunca escribe `response`, así que una respuesta concurrente no se
   *      pierde) y se inserta a quien entra, sin respuesta.
   *   5. Partido `confirmado` → MATCH_CALLUP a quienes ENTRARON en este guardado
   *      (nunca a mí). Volver a guardar la misma lista no repite avisos. Con el
   *      partido `propuesto` no se avisa: lo hace aceptar (callups/notifications.ts).
   *   6. La respuesta se lee dentro de la transacción.
   */
  async save(userId: string, matchId: string, input: SaveCallupInput): Promise<CallupView> {
    const seat = await resolveTeamSeat(userId, matchId, input.teamId);
    if (seat.myRole !== 'capitan') {
      throw new ApiError(403, NOT_TEAM_CAPTAIN_MESSAGE);
    }
    if (isCallupClosed(seat, clock.now())) {
      throw callupClosedError();
    }
    const teamId = seat.team.id;
    try {
      return await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        if (!(await lockCaptainMembership(tx, teamId, userId))) {
          const membership = await tx.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } });
          throw membership ? new ApiError(403, NOT_TEAM_CAPTAIN_MESSAGE) : matchNotFound();
        }
        const status = await this.lockOpenMatch(tx, seat);

        const wanted = input.players.map((player) => player.userId);
        const members =
          wanted.length > 0
            ? await tx.teamMember.findMany({ where: { teamId, userId: { in: wanted } }, select: { userId: true } })
            : [];
        if (members.length !== wanted.length) {
          throw notAMemberError();
        }

        const existing = await tx.matchCallup.findMany({
          where: { matchId, teamId },
          select: { userId: true, role: true },
        });
        const current = new Map(existing.map((row) => [row.userId, row.role]));
        const wantedSet = new Set(wanted);
        const removed = existing.filter((row) => !wantedSet.has(row.userId)).map((row) => row.userId);
        const added = input.players.filter((player) => !current.has(player.userId));
        if (removed.length > 0) {
          await tx.matchCallup.deleteMany({ where: { matchId, teamId, userId: { in: removed } } });
        }
        for (const role of ['titular', 'banca'] as const) {
          const changed = input.players
            .filter((player) => player.role === role && current.has(player.userId) && current.get(player.userId) !== role)
            .map((player) => player.userId);
          if (changed.length > 0) {
            await tx.matchCallup.updateMany({ where: { matchId, teamId, userId: { in: changed } }, data: { role } });
          }
        }
        if (added.length > 0) {
          await tx.matchCallup.createMany({
            data: added.map((player) => ({ matchId, teamId, userId: player.userId, role: player.role })),
          });
        }
        if (status === 'confirmado') {
          await notifyMany(
            tx,
            added.map((player) => ({
              userId: player.userId,
              type: 'MATCH_CALLUP',
              actorId: userId,
              matchId,
              teamId: null,
            })),
          );
        }
        return this.buildView(tx, seat, userId, false);
      }, TX_OPTIONS);
    } catch (err) {
      if (isForeignKeyViolation(err)) {
        // Defensa en profundidad: la FK a TeamMember rechazó a alguien que dejó de ser
        // miembro. Con el lock del paso 1 no debería ocurrir; si ocurre, es un 422 y no un 500.
        throw notAMemberError();
      }
      throw err;
    }
  }

  /**
   * POST …/response: el jugador CONVOCADO responde "voy" o "no_puedo".
   * Pre-chequeos sin lock: 404 → 400 TEAM_REQUIRED → 403 NOT_CONVENED → 409
   * CALLUP_CLOSED. En la transacción (mismo orden de locks que guardar):
   *   1. FOR SHARE de MI membresía: si me quitaron del equipo → 404; quitarme
   *      mientras respondo espera al COMMIT (y después borra mi fila por CASCADE).
   *   2. FOR SHARE del partido; `now` después de los locks → 409 si se cerró.
   *   3. UPDATE condicional de MI fila: solo escribe si la respuesta CAMBIA.
   *      Repetir la misma respuesta no escribe ni avisa (idempotente); dos
   *      envíos simultáneos quedan en fila por el lock de la fila y el segundo
   *      re-evalúa el WHERE sobre la versión nueva. Sin fila → 403 NOT_CONVENED
   *      (el capitán me sacó de la lista en el medio).
   *   4. Pasé a "no_puedo" → MATCH_CALLUP_DECLINED al capitán ACTUAL (nunca a mí
   *      mismo si el capitán soy yo). "No puedo" no mueve a nadie a la banca.
   */
  async respond(userId: string, matchId: string, input: CallupResponseInput): Promise<CallupView> {
    const seat = await resolveTeamSeat(userId, matchId, input.teamId);
    const teamId = seat.team.id;
    const rowKey = { matchId_teamId_userId: { matchId, teamId, userId } };
    const convened = await prisma.matchCallup.findUnique({ where: rowKey, select: { userId: true } });
    if (!convened) {
      throw notConvenedError();
    }
    if (isCallupClosed(seat, clock.now())) {
      throw callupClosedError();
    }
    return prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      if (!(await lockMembershipShared(tx, teamId, userId))) {
        throw matchNotFound();
      }
      await this.lockOpenMatch(tx, seat);
      const now = clock.now();
      const { count } = await tx.matchCallup.updateMany({
        where: { matchId, teamId, userId, OR: [{ response: null }, { response: { not: input.response } }] },
        data: { response: input.response, respondedAt: now },
      });
      if (count === 0) {
        // O ya tenía esa respuesta (idempotente) o ya no estoy convocado.
        const still = await tx.matchCallup.findUnique({ where: rowKey, select: { userId: true } });
        if (!still) {
          throw notConvenedError();
        }
      } else if (input.response === 'no_puedo') {
        await notifyTeamCaptain(tx, teamId, {
          type: 'MATCH_CALLUP_DECLINED',
          actorId: userId,
          matchId,
          teamId: null,
        });
      }
      return this.buildView(tx, seat, userId, false);
    }, TX_OPTIONS);
  }

  /**
   * FOR SHARE de la fila del partido y re-chequeo de la ventana con su estado
   * VIGENTE; el instante se toma DESPUÉS del lock (una espera no cuela una
   * escritura fuera de plazo). Devuelve el estado bajo lock.
   */
  private async lockOpenMatch(tx: Db, seat: TeamSeat): Promise<string> {
    const locked = await lockMatchShared(tx, seat.matchId);
    if (!locked) {
      throw matchNotFound();
    }
    if (isCallupClosed({ status: locked.status, startAt: seat.startAt }, clock.now())) {
      throw callupClosedError();
    }
    return locked.status;
  }

  /**
   * Lee el plantel ACTUAL (solo id, rol y nombre: el correo ni se pide) y las
   * filas de la convocatoria, y arma la vista para `viewerId`.
   */
  private async buildView(db: Db, seat: TeamSeat, viewerId: string, closed: boolean): Promise<CallupView> {
    const teamId = seat.team.id;
    const members = await db.teamMember.findMany({
      where: { teamId },
      include: { user: { select: { nombre: true } } },
    });
    const rows = await db.matchCallup.findMany({
      where: { matchId: seat.matchId, teamId },
      select: { userId: true, role: true, response: true, respondedAt: true },
    });
    return toCallupView({ team: seat.team, members, rows, viewerId, closed });
  }
}

function notAMemberError(): ApiError {
  return callupError(422, 'players', NOT_A_MEMBER_CODE, NOT_A_MEMBER_MESSAGE);
}

function notConvenedError(): ApiError {
  return callupError(403, 'response', NOT_CONVENED_CODE, NOT_CONVENED_MESSAGE);
}

/** P2003 de Prisma: violación de una FK (acá, la de match_callups hacia TeamMember). */
function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2003';
}
