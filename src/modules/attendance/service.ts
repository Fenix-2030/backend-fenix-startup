import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { clock } from '../../utils/clock';
import { lockCaptainMembership, lockMatchShared, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { matchNotFound, resolveTeamSeat, type TeamSeat } from '../callups/seat';
import {
  attendanceError,
  attendanceList,
  attendanceNotAvailableError,
  isAttendanceAvailable,
  NOT_IN_LIST_CODE,
  NOT_IN_LIST_MESSAGE,
  NOT_TEAM_CAPTAIN_MESSAGE,
  toAttendanceView,
  type AttendanceCallupRow,
  type AttendanceMemberRow,
  type AttendanceView,
} from './serialization';
import type { SaveAttendanceInput } from './validation';

/** Cliente de lectura/escritura: el singleton o el `tx` de una interactive transaction. */
type Db = Prisma.TransactionClient;

/**
 * Asistencia al partido (SCRUM-228, match-path; CONTRATO de gestión deportiva §5).
 *
 * Autorización: la de la convocatoria (`resolveTeamSeat`, callups/seat.ts). Solo
 * miembros ACTUALES de uno de los dos equipos; cada equipo ve SOLO la suya; el
 * resto (un tercero, un ex miembro, el rival pidiéndola con `teamId`) recibe el
 * mismo 404 que un partido inexistente; quien integra los dos equipos debe
 * enviar `teamId` (400 `TEAM_REQUIRED`). Solo el capitán ACTUAL la edita.
 *
 * Disponible solo con el partido `confirmado`, terminado y no cerrado como "no
 * se jugó"; si no, 409 `ATTENDANCE_NOT_AVAILABLE` (también en el GET).
 *
 * No genera notificaciones ni puntajes, y no se publica: este módulo no importa
 * el emisor de avisos ni escribe fuera de `match_attendance`.
 *
 * Escritura: UNA interactive transaction con `lock_timeout` (55P03 → 503) y el
 * mismo orden de locks que la convocatoria (src/utils/dbLocks.ts):
 * TeamMember → matches → match_attendance. Sin locks de Team y sin FKs a "Team"
 * (lección de SCRUM-192). Un equipo archivado NO impide registrar la asistencia
 * de un partido ya jugado (igual que cargar el resultado, SCRUM-197).
 */
export class AttendanceService {
  /** GET: la asistencia de MI equipo. */
  async get(userId: string, matchId: string, teamId: string | null): Promise<AttendanceView> {
    const seat = await resolveTeamSeat(userId, matchId, teamId);
    if (!isAttendanceAvailable(seat, clock.now())) {
      throw attendanceNotAvailableError();
    }
    const { members, callup } = await this.readList(prisma, seat);
    return this.buildView(prisma, seat, members, callup, userId);
  }

  /**
   * PUT: el capitán ACTUAL reemplaza la asistencia de su equipo. Se puede
   * corregir cuantas veces haga falta.
   * Pre-chequeos sin lock (respuestas claras): 404 → 400 TEAM_REQUIRED → 403 (no
   * soy capitán) → 409 ATTENDANCE_NOT_AVAILABLE. Después, en la transacción:
   *   1. Lock de MI membresía de capitán (UPDATE no-op). Ya no soy capitán → 403
   *      (o 404 si dejé el equipo). Como quitar a un miembro toma este mismo
   *      lock, la lista no pierde a nadie mientras guardo.
   *   2. FOR SHARE de la fila del partido, con su estado y su cierre VIGENTES; el
   *      `now` se toma después de los locks. Si mientras tanto los capitanes lo
   *      cerraron como "no se jugó" → 409 (cerrar toma FOR NO KEY UPDATE sobre
   *      esa fila: queda antes o después, nunca en el medio).
   *   3. La lista del partido (convocados o, sin convocatoria, miembros
   *      actuales), leída bajo esos locks. Un `userId` fuera de ella → 422
   *      NOT_IN_LIST sin escribir nada.
   *   4. Diferencia contra lo guardado, EN SITIO: se borra a quien queda sin
   *      marcar, se actualiza a quien cambia y se inserta a quien se marca por
   *      primera vez. Guardar lo mismo dos veces no escribe.
   *   5. La respuesta se lee dentro de la transacción.
   */
  async save(userId: string, matchId: string, input: SaveAttendanceInput): Promise<AttendanceView> {
    const seat = await resolveTeamSeat(userId, matchId, input.teamId);
    if (seat.myRole !== 'capitan') {
      throw new ApiError(403, NOT_TEAM_CAPTAIN_MESSAGE);
    }
    if (!isAttendanceAvailable(seat, clock.now())) {
      throw attendanceNotAvailableError();
    }
    const teamId = seat.team.id;
    try {
      return await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        if (!(await lockCaptainMembership(tx, teamId, userId))) {
          const membership = await tx.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } });
          throw membership ? new ApiError(403, NOT_TEAM_CAPTAIN_MESSAGE) : matchNotFound();
        }
        const locked = await lockMatchShared(tx, matchId);
        if (!locked) {
          throw matchNotFound();
        }
        // El instante se toma DESPUÉS de los locks; estado y cierre son los de la fila bloqueada.
        const lockedMatch = { status: locked.status, closureStatus: locked.closureStatus, endAt: seat.endAt };
        if (!isAttendanceAvailable(lockedMatch, clock.now())) {
          throw attendanceNotAvailableError();
        }

        const { members, callup } = await this.readList(tx, seat);
        const listed = new Set(attendanceList(members, callup).map((entry) => entry.userId));
        if (input.players.some((player) => !listed.has(player.userId))) {
          throw notInListError();
        }

        const existing = await tx.matchAttendance.findMany({
          where: { matchId, teamId },
          select: { userId: true, attended: true },
        });
        const current = new Map(existing.map((row) => [row.userId, row.attended]));
        const marked = input.players.filter(
          (player): player is { userId: string; attended: boolean } => player.attended !== null,
        );
        const markedIds = new Set(marked.map((player) => player.userId));
        const removed = existing.filter((row) => !markedIds.has(row.userId)).map((row) => row.userId);
        if (removed.length > 0) {
          await tx.matchAttendance.deleteMany({ where: { matchId, teamId, userId: { in: removed } } });
        }
        for (const attended of [true, false]) {
          const changed = marked
            .filter((player) => player.attended === attended && current.get(player.userId) === !attended)
            .map((player) => player.userId);
          if (changed.length > 0) {
            await tx.matchAttendance.updateMany({ where: { matchId, teamId, userId: { in: changed } }, data: { attended } });
          }
        }
        const added = marked.filter((player) => !current.has(player.userId));
        if (added.length > 0) {
          await tx.matchAttendance.createMany({
            data: added.map((player) => ({ matchId, teamId, userId: player.userId, attended: player.attended })),
          });
        }
        return this.buildView(tx, seat, members, callup, userId);
      }, TX_OPTIONS);
    } catch (err) {
      if (isForeignKeyViolation(err)) {
        // Defensa en profundidad: la FK a TeamMember rechazó a alguien que dejó de ser
        // miembro. Con el lock del paso 1 no debería ocurrir; si ocurre, es un 422 y no un 500.
        throw notInListError();
      }
      throw err;
    }
  }

  /**
   * El plantel ACTUAL (solo id, rol y nombre: el correo ni se pide) y la
   * convocatoria del equipo para este partido. De ahí sale la lista.
   */
  private async readList(db: Db, seat: TeamSeat): Promise<{ members: AttendanceMemberRow[]; callup: AttendanceCallupRow[] }> {
    const teamId = seat.team.id;
    const members = await db.teamMember.findMany({
      where: { teamId },
      include: { user: { select: { nombre: true } } },
    });
    const callup = await db.matchCallup.findMany({
      where: { matchId: seat.matchId, teamId },
      select: { userId: true, role: true },
    });
    return { members, callup };
  }

  private async buildView(
    db: Db,
    seat: TeamSeat,
    members: AttendanceMemberRow[],
    callup: AttendanceCallupRow[],
    viewerId: string,
  ): Promise<AttendanceView> {
    const teamId = seat.team.id;
    const rows = await db.matchAttendance.findMany({
      where: { matchId: seat.matchId, teamId },
      select: { userId: true, attended: true },
    });
    return toAttendanceView({ teamId, members, callup, rows, viewerId });
  }
}

function notInListError(): ApiError {
  return attendanceError(422, 'players', NOT_IN_LIST_CODE, NOT_IN_LIST_MESSAGE);
}

/** P2003 de Prisma: violación de una FK (acá, la de match_attendance hacia TeamMember). */
function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2003';
}
