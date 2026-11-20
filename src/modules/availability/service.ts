import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { INVALID_SESSION_MESSAGE } from '../../middleware/requireAuth';
import { clock } from '../../utils/clock';
import { lockUserForUpdate, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { readTeamAvailability, readUserAvailability, replaceUserAvailability } from './repository';
import type { AvailabilityCell } from './rules';
import {
  toMyAvailabilityView,
  toTeamAvailabilityView,
  type MyAvailabilityView,
  type TeamAvailabilityView,
} from './serialization';

/** Mismo 404 (status y message) que `GET /api/teams/:teamId` para un equipo inexistente. */
export const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';

/**
 * Disponibilidad semanal del jugador (SCRUM-224, contrato de gestión deportiva §3).
 *
 * Es un dato personal. Quién ve qué:
 * - Cada persona lee y reemplaza SOLO la suya (`/users/me/availability`; el
 *   usuario sale del token, nunca del path ni del body).
 * - El resumen del equipo lo ven solo sus miembros ACTUALES; cualquier otro
 *   recibe el 404 plano de un equipo inexistente (sin leak de existencia). Un
 *   jugador ve cuántos pueden en cada casilla; solo el capitán ve quiénes
 *   (`userId` y `name`, nunca correo). Quien deja el equipo deja de contar en
 *   ese resumen en el mismo instante: el resumen parte de `TeamMember`.
 * - Equipos archivados: igual que `GET /api/teams/:teamId` (sus miembros lo
 *   siguen viendo), por eso acá no se consulta `Team.archived`.
 * - Este módulo no escribe registros (ni `console`, ni el body en errores).
 *
 * Token válido de un usuario que ya no existe → el MISMO 401 que una sesión
 * inválida, como `/users/me`.
 */
export class AvailabilityService {
  async getMine(userId: string): Promise<MyAvailabilityView> {
    const record = await readUserAvailability(userId);
    if (!record) {
      throw new ApiError(401, INVALID_SESSION_MESSAGE);
    }
    return toMyAvailabilityView(record.slots, record.updatedAt);
  }

  /**
   * REEMPLAZA (no suma) la disponibilidad en UNA interactive transaction, con
   * el patrón de `PUT /users/me/comunas`: `lock_timeout` y lock
   * `FOR NO KEY UPDATE` de la fila del usuario, que serializa dos PUT
   * concurrentes del mismo usuario (el segundo espera el COMMIT del primero y
   * pisa todo: queda el estado completo de UNO, nunca una mezcla; si espera más
   * que `TX_LOCK_TIMEOUT_MS` responde 503 reintentable, no 500).
   * Locks: fila de `users` → cabecera → casillas del propio usuario. No toca
   * "Team" ni "TeamMember" (las tablas no tienen FK a equipos), así que no
   * entra en el orden global de dbLocks ni puede cerrar un ciclo con archivar,
   * transferir o quitar miembros.
   * `updatedAt` se toma DESPUÉS de obtener el lock: avanza en el orden en que
   * se confirman los guardados. Cada PUT exitoso lo actualiza, también si las
   * casillas no cambiaron (es "cuándo guardó por última vez").
   * Idempotente: repetir el mismo body deja las mismas casillas.
   * La respuesta se arma con lo que ESTA transacción escribió.
   */
  async replaceMine(userId: string, slots: readonly AvailabilityCell[]): Promise<MyAvailabilityView> {
    const updatedAt = await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const locked = await lockUserForUpdate(tx, userId);
      if (!locked) {
        throw new ApiError(401, INVALID_SESSION_MESSAGE);
      }
      const now = clock.now();
      await replaceUserAvailability(tx, userId, slots, now);
      return now;
    }, TX_OPTIONS);
    return toMyAvailabilityView(slots, updatedAt);
  }

  /**
   * Resumen del equipo para uno de sus miembros.
   * 1. Pre-chequeo barato de membresía: quien no es miembro recibe el 404 sin
   *    que se lea la disponibilidad de nadie.
   * 2. UNA consulta trae miembros actuales, quién respondió y sus casillas. La
   *    autorización se decide OTRA VEZ con ese mismo snapshot: si quien pregunta
   *    ya no figura (lo quitaron entre 1 y 2) → 404; y su rol en el snapshot
   *    decide si ve nombres (una transferencia de capitanía rige desde el
   *    request siguiente, como SCRUM-96).
   */
  async getTeamSummary(userId: string, teamId: string): Promise<TeamAvailabilityView> {
    const membership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (!membership) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    const members = await readTeamAvailability(teamId);
    const viewer = members.find((member) => member.userId === userId);
    if (!viewer) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    return toTeamAvailabilityView(members, { includeMembers: viewer.role === 'capitan' });
  }
}
