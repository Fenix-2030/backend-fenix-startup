import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { clock } from '../../utils/clock';
import {
  lockPendingMatchesOfTeam,
  lockTeamForNoKeyUpdate,
  lockTeamForUpdate,
  lockTeamsShared,
  setLockTimeout,
} from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { replaceTeamComunas, resolveComunas, teamsComunas, userComunas } from '../comunas/service';
import { TEAM_MAX_MEMBERS, teamFullError } from './membershipPolicy';
import { findRivals } from './rivalsRepository';
import {
  toMemberView,
  toRivalView,
  toTeamDetail,
  toTeamSummary,
  type MemberView,
  type RivalsPageView,
  type TeamDetailView,
  type TeamMemberRow,
  type TeamRow,
  type TeamSummaryView,
} from './serialization';
import {
  FORMAT_SPORT,
  FORMAT_SPORT_ERROR,
  type CreateTeamInput,
  type MemberRole,
  type RivalsQueryInput,
  type UpdateTeamInput,
} from './validation';

const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
/** Mismo message que el 400 de validación de routes.ts (comuna inexistente en el catálogo). */
const TEAM_INVALID_MESSAGE = 'Datos de equipo inválidos';
const NOT_CAPTAIN_MESSAGE = 'Solo el capitán puede realizar esta acción';
export const RIVALS_NOT_CAPTAIN_MESSAGE = 'Solo el capitán puede buscar rivales';
const MEMBER_NOT_FOUND_MESSAGE = 'El usuario no es miembro del equipo';
const EMAIL_NOT_REGISTERED_MESSAGE = 'No existe un usuario registrado con ese email';
const ALREADY_MEMBER_MESSAGE = 'El usuario ya es miembro del equipo';
export const CAPTAIN_SELF_MESSAGE = 'Transfiere la capitanía o elimina el equipo';
export const CAPTAIN_TRANSFER_CONFLICT_MESSAGE =
  'Otra transferencia de capitanía está en curso; recarga e intenta de nuevo';
export const CAPTAIN_ONLY_BY_TRANSFER_MESSAGE =
  'La capitanía solo cambia por transferencia: promueve a otro miembro a capitán';
export const CANNOT_REMOVE_CAPTAIN_MESSAGE =
  'No se puede quitar al capitán del equipo; recarga e intenta de nuevo';
export const TEAM_HAS_UPCOMING_MATCHES_MESSAGE =
  'El equipo tiene partidos confirmados próximos. Cancélalos (o pídele al organizador que los cancele) antes de archivarlo.';
/** Nombre del índice único parcial (migración 20261022090000_unique_team_captain). */
const CAPTAIN_INDEX_NAME = 'team_members_one_captain_per_team';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Servicio de equipos y membresías (SCRUM-15). Reglas de autorización:
 * - Cualquier miembro: GET list/detalle (incluye equipos archivados).
 * - Solo capitán: crear nada más que su rol en editar/archivar/miembros.
 * - No-miembro: 404 plano (sin leak de existencia).
 * - Mutaciones sobre equipos archivados: 404 (soft-delete efectivo).
 * - Invariante "exactamente 1 capitán" garantizado en transacción y, desde
 *   SCRUM-31, respaldado en DB por el índice único parcial
 *   `team_members_one_captain_per_team` (violación P2002 → 409).
 * - Carreras (SCRUM-31): las mutaciones de membresía bloquean la fila del
 *   capitán solicitante y escriben condicionadas al rol; si no afectan filas
 *   se relee para responder 404/409/403 (nunca 500 ni 0 capitanes).
 */
export class TeamsService {
  /**
   * Crea el equipo, al creador como capitán y (SCRUM-45) las comunas del
   * equipo en UNA transacción. Comunas: las de `comunaIds` si vinieron
   * (resueltas contra el catálogo ANTES de escribir: 400 sin filas creadas);
   * si no, una copia de las del creador (pueden ser 0).
   * SCRUM-220: guarda `format` (la validación ya rechazó un formato con un
   * deporte que no es fútbol).
   */
  async create(input: CreateTeamInput, userId: string): Promise<TeamDetailView> {
    const team = await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const comunas = input.comunaIds
        ? await resolveComunas(tx, input.comunaIds, TEAM_INVALID_MESSAGE)
        : await userComunas(tx, userId);
      const created = await tx.team.create({
        data: { name: input.name, sport: input.sport, logoUrl: input.logoUrl, format: input.format },
      });
      await tx.teamMember.create({
        data: { teamId: created.id, userId, role: 'capitan' },
      });
      await replaceTeamComunas(
        tx,
        created.id,
        comunas.map((comuna) => comuna.id),
      );
      return created;
    }, TX_OPTIONS);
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
    const comunasByTeam = await teamsComunas(
      prisma,
      rows.map((row) => row.team.id),
    );
    const teams: TeamSummaryView[] = [];
    for (const row of rows) {
      const memberCount = await prisma.teamMember.count({ where: { teamId: row.team.id } });
      teams.push(toTeamSummary(row.team, memberCount, row.myRole, comunasByTeam.get(row.team.id) ?? []));
    }
    return { teams };
  }

  /**
   * Detalle para miembros (incluidos equipos archivados); 404 plano si no.
   * SCRUM-96: el email de los miembros sale solo si el viewer es capitán; el
   * rol se evalúa en cada request (una transferencia de capitanía surte efecto
   * en el siguiente GET) y, si no es capitán, el email ni se lee de la base.
   */
  async getDetail(userId: string, teamId: string): Promise<TeamDetailView> {
    const { team, role } = await this.requireMember(userId, teamId);
    return this.buildDetail(team, role === 'capitan');
  }

  /**
   * `db`: cliente donde se leen miembros y comunas. SCRUM-113: `changeRole`
   * pasa su `tx` para que la respuesta se lea ANTES del commit de la
   * transferencia.
   */
  private async buildDetail(
    team: TeamRow,
    includeEmail: boolean,
    db: Tx | typeof prisma = prisma,
  ): Promise<TeamDetailView> {
    const members = await db.teamMember.findMany({
      where: { teamId: team.id },
      include: { user: { select: { id: true, email: includeEmail, nombre: true } } },
      orderBy: { joinedAt: 'asc' },
    });
    const comunas = await teamsComunas(db, [team.id]);
    return toTeamDetail(team, members, comunas.get(team.id) ?? [], { includeEmail });
  }

  /**
   * Edita el equipo (solo capitán). Sin `comunaIds`: igual que antes
   * (SCRUM-15). Con `comunaIds` (SCRUM-45): en UNA transacción y en el orden
   * global de locks (dbLocks): `FOR UPDATE` del equipo (404 si se archivó en
   * paralelo; serializa PATCHs concurrentes y contra archivar), lock de mi
   * capitanía (403 si una transferencia me degradó), resolución de comunas
   * (400 sin escribir nada), campos escalares + `updatedAt` y reemplazo de
   * team_comunas.
   * SCRUM-220: con `sport` o `format` va por la MISMA transacción (mismos locks,
   * mismo orden), porque el formato depende del deporte que queda guardado y dos
   * PATCH concurrentes (uno cambia el deporte, otro pone el formato) no pueden
   * decidir sobre un deporte ya viejo. Ver `applyFormatRule`.
   */
  async update(userId: string, teamId: string, patch: UpdateTeamInput): Promise<TeamDetailView> {
    await this.requireCaptain(userId, teamId);
    const { comunaIds, ...fields } = patch;
    const touchesFormatRule = fields.sport !== undefined || fields.format !== undefined;
    if (comunaIds === undefined && !touchesFormatRule) {
      await prisma.team.update({ where: { id: teamId }, data: fields });
      return this.getDetail(userId, teamId);
    }
    await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const team = await lockTeamForUpdate(tx, teamId);
      if (!team || team.archived) {
        throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
      }
      await this.lockCaptainMembership(tx, teamId, userId);
      const data = touchesFormatRule ? await this.applyFormatRule(tx, teamId, fields) : fields;
      const comunas =
        comunaIds === undefined ? null : await resolveComunas(tx, comunaIds, TEAM_INVALID_MESSAGE);
      await tx.team.update({ where: { id: teamId }, data: { ...data, updatedAt: new Date() } });
      if (comunas !== null) {
        await replaceTeamComunas(
          tx,
          teamId,
          comunas.map((comuna) => comuna.id),
        );
      }
    }, TX_OPTIONS);
    return this.getDetail(userId, teamId);
  }

  /**
   * SCRUM-220: "el formato solo vale con fútbol", decidido con la fila del
   * equipo ya bloqueada (`FOR UPDATE`), así que el deporte guardado no cambia
   * hasta el COMMIT. Según el deporte que QUEDA (el del body o, si no vino, el
   * guardado):
   * - fútbol → los campos tal cual (el formato solo cambia si vino en el body);
   * - otro deporte y el body pide un formato → 400 en `format`, sin escribir nada;
   * - otro deporte → `format: null` en el mismo UPDATE (deja de ser fútbol).
   * El CHECK "Team_format_check" respalda la regla en la base.
   */
  private async applyFormatRule(
    tx: Tx,
    teamId: string,
    fields: Omit<UpdateTeamInput, 'comunaIds'>,
  ): Promise<Omit<UpdateTeamInput, 'comunaIds'>> {
    let sport: string | undefined = fields.sport;
    if (sport === undefined) {
      const current = await tx.team.findUnique({ where: { id: teamId }, select: { sport: true } });
      sport = current?.sport;
    }
    if (sport === FORMAT_SPORT) {
      return fields;
    }
    if (fields.format !== undefined && fields.format !== null) {
      throw new ApiError(400, TEAM_INVALID_MESSAGE, [{ field: 'format', message: FORMAT_SPORT_ERROR }]);
    }
    return { ...fields, format: null };
  }

  /**
   * SOFT-DELETE (SCRUM-15) + efecto sobre partidos (SCRUM-43). En UNA
   * interactive transaction y en este orden (ver orden global en dbLocks):
   *   1. `FOR UPDATE` sobre la fila del equipo: espera a cualquier
   *      accept/reject/propuesta en curso que lo involucre (toman `FOR SHARE`)
   *      y bloquea a las que lleguen después hasta el COMMIT. Archivado (o
   *      inexistente) bajo lock → 404, como el pre-chequeo.
   *   2. Lock de mi membresía de capitán (403 si una transferencia me degradó).
   *   3. Partido `confirmado` con `startAt > ahora` en cualquier lado → 409 y
   *      NO cambia nada (rollback). Bajo el lock del paso 1 ningún partido del
   *      equipo puede pasar a confirmado en paralelo.
   *   4. Todos sus partidos `propuesto` (enviados o recibidos, cualquier
   *      fecha) → `cancelado` (locks en orden de id + `updateMany`
   *      condicionado a `status='propuesto'`).
   *   5. `archived = true`.
   * Confirmados pasados y terminales (rechazado/cancelado) no se tocan.
   */
  async archive(userId: string, teamId: string): Promise<void> {
    await this.requireCaptain(userId, teamId);
    await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const team = await lockTeamForUpdate(tx, teamId);
      if (!team || team.archived) {
        throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
      }
      await this.lockCaptainMembership(tx, teamId, userId);
      const upcomingConfirmed = await tx.match.count({
        where: { status: 'confirmado', startAt: { gt: new Date() }, teams: { some: { teamId } } },
      });
      if (upcomingConfirmed > 0) {
        throw new ApiError(409, TEAM_HAS_UPCOMING_MATCHES_MESSAGE);
      }
      await lockPendingMatchesOfTeam(tx, teamId);
      await tx.match.updateMany({
        where: { status: 'propuesto', teams: { some: { teamId } } },
        data: { status: 'cancelado' },
      });
      await tx.team.update({ where: { id: teamId }, data: { archived: true } });
    }, TX_OPTIONS);
  }

  /**
   * Rivales sugeridos para `teamId` (SCRUM-46). Authz: 404 si el equipo no
   * existe, está archivado o no soy miembro (mismo mensaje, sin leak); 403 si
   * soy miembro pero no capitán. Candidatos, orden, búsqueda, paginación y
   * `total` se resuelven en SQL (rivalsRepository); las comunas de la página
   * se cargan en UNA consulta extra (sin N+1). Solo datos públicos del rival.
   */
  async searchRivals(userId: string, teamId: string, query: RivalsQueryInput): Promise<RivalsPageView> {
    const membership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    if (!membership) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    const team = await prisma.team.findUnique({ where: { id: teamId } });
    if (!team || team.archived) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    if (membership.role !== 'capitan') {
      throw new ApiError(403, RIVALS_NOT_CAPTAIN_MESSAGE);
    }
    const page = await findRivals({
      teamId,
      userId,
      sport: team.sport,
      search: query.search,
      limit: query.limit,
      offset: query.offset,
    });
    const comunasByTeam = await teamsComunas(
      prisma,
      page.rows.map((row) => row.id),
    );
    return {
      teams: page.rows.map((row) => toRivalView(row, comunasByTeam.get(row.id) ?? [])),
      total: page.total,
      limit: query.limit,
      offset: query.offset,
      teamHasComunas: page.teamHasComunas,
    };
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
      member = await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        const team = await lockTeamForNoKeyUpdate(tx, teamId);
        if (!team || team.archived) {
          throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
        }
        await this.lockCaptainMembership(tx, teamId, userId);

        const existing = await tx.teamMember.findUnique({
          where: { teamId_userId: { teamId, userId: user.id } },
        });
        if (existing) {
          throw new ApiError(409, ALREADY_MEMBER_MESSAGE);
        }
        const memberCount = await tx.teamMember.count({ where: { teamId } });
        if (memberCount >= TEAM_MAX_MEMBERS) {
          throw teamFullError('teamId');
        }
        return tx.teamMember.create({
          data: { teamId, userId: user.id, role: 'jugador' },
        });
      }, TX_OPTIONS);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ApiError(409, ALREADY_MEMBER_MESSAGE);
      }
      throw err;
    }
    // SCRUM-192: sin TEAM_MEMBER_JOINED a propósito. Quien agrega es el capitán, el único
    // destinatario de ese aviso (nunca se notifica al propio actor). Solo notifica la aceptación
    // de un enlace (invites/service.ts → onMemberJoined).
    // Solo el capitán llega aquí (requireCaptain): la respuesta lleva el email (SCRUM-96, AC-3).
    return toMemberView(
      { ...member, user: { id: user.id, email: user.email, nombre: user.nombre } },
      { includeEmail: true },
    );
  }

  /**
   * Cambia el rol de un miembro (SCRUM-31). La capitanía SOLO cambia por
   * transferencia (promover a otro a `capitan`):
   * - `jugador` sobre el capitán → 409 (sobre sí mismo, mensaje histórico);
   *   sobre un jugador → idempotente, sin escritura.
   * - Transferencia, en UNA transacción y en este orden (el índice único
   *   parcial no admite 2 capitanes ni transitoriamente):
   *   1. degradar al solicitante exigiendo que SIGA siendo capitán (bloquea su
   *      fila; si una transferencia concurrente ya lo degradó, count=0 → 409);
   *   2. promover al destino exigiendo que siga siendo `jugador`; count=0 →
   *      se relee: 404 si ya no es miembro, 409 si no.
   *   P2002 del índice de capitán (otro capitán promovido en carrera) → 409.
   * - SCRUM-153: el primer lock de la transacción es `FOR SHARE` del equipo
   *   (orden global de dbLocks): espera a un archivado en curso y, si commiteó,
   *   404 sin tocar roles (`requireCaptain` lee sin lock).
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
    if (role === 'jugador') {
      // El destino es capitán: degradarlo dejaría al equipo sin capitán.
      throw new ApiError(
        409,
        targetUserId === userId ? CAPTAIN_SELF_MESSAGE : CAPTAIN_ONLY_BY_TRANSFER_MESSAGE,
      );
    }
    try {
      return await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        await this.lockActiveTeamShared(tx, teamId);
        const demoted = await tx.teamMember.updateMany({
          where: { teamId, userId, role: 'capitan' },
          data: { role: 'jugador' },
        });
        if (demoted.count !== 1) {
          throw new ApiError(409, CAPTAIN_TRANSFER_CONFLICT_MESSAGE);
        }
        const promoted = await tx.teamMember.updateMany({
          where: { teamId, userId: targetUserId, role: 'jugador' },
          data: { role: 'capitan' },
        });
        if (promoted.count !== 1) {
          const current = await tx.teamMember.findUnique({
            where: { teamId_userId: { teamId, userId: targetUserId } },
          });
          throw current
            ? new ApiError(409, CAPTAIN_TRANSFER_CONFLICT_MESSAGE)
            : new ApiError(404, MEMBER_NOT_FOUND_MESSAGE);
        }
        // SCRUM-96 (AC-3): la respuesta del PATCH es para quien hizo la operación
        // COMO capitán (autorizado arriba y re-verificado con lock en esta
        // transacción), así que lleva los emails aunque ya no lo sea. Desde el
        // siguiente request rige su rol actual (AC-4).
        // SCRUM-113: se lee DENTRO de la transacción, antes del commit. El nuevo
        // capitán solo puede agregar miembros cuando su promoción está
        // commiteada (su requireCaptain no la ve antes), así que ningún alta
        // suya puede aparecer con email en esta respuesta al ex-capitán.
        const team = await tx.team.findUnique({ where: { id: teamId } });
        if (!team) {
          throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
        }
        return this.buildDetail(team, true, tx);
      }, TX_OPTIONS);
    } catch (err) {
      if (isCaptainIndexViolation(err)) {
        throw new ApiError(409, CAPTAIN_TRANSFER_CONFLICT_MESSAGE);
      }
      throw err;
    }
  }

  /**
   * Quita a un jugador (SCRUM-31). En UNA transacción: bloquea la fila del
   * solicitante exigiendo que siga siendo capitán (cierra la autorización
   * desactualizada y serializa contra transferencias) y borra al destino solo
   * si es `jugador`. Si no borró nada se relee: 404 si ya no es miembro
   * (doble remove), 409 si ahora es capitán. SCRUM-153: antes, `FOR SHARE` del
   * equipo (orden global de dbLocks); archivado en paralelo → 404 sin borrar.
   * SCRUM-193: si borró, anula además el enlace de invitación vigente del equipo.
   */
  async removeMember(userId: string, teamId: string, targetUserId: string): Promise<void> {
    await this.requireCaptain(userId, teamId);
    if (targetUserId === userId) {
      throw new ApiError(409, CAPTAIN_SELF_MESSAGE);
    }
    await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      await this.lockActiveTeamShared(tx, teamId);
      await this.lockCaptainMembership(tx, teamId, userId);
      const removed = await tx.teamMember.deleteMany({
        where: { teamId, userId: targetUserId, role: 'jugador' },
      });
      if (removed.count === 1) {
        // SCRUM-193 (review de seguridad, M2): el enlace de invitación vigente se anula en la
        // MISMA transacción, para que la persona quitada no vuelva a entrar con él. El capitán
        // obtiene uno nuevo con POST /invite-link. Orden de locks: Team (FOR SHARE, arriba) →
        // TeamMember → team_invite_links; aceptar y crear/rotar toman FOR NO KEY UPDATE del
        // equipo, que choca con este FOR SHARE, así que quedan serializados contra esta baja.
        await tx.teamInviteLink.updateMany({
          where: { teamId, revokedAt: null },
          data: { revokedAt: clock.now() },
        });
        return;
      }
      const current = await tx.teamMember.findUnique({
        where: { teamId_userId: { teamId, userId: targetUserId } },
      });
      if (!current) {
        throw new ApiError(404, MEMBER_NOT_FOUND_MESSAGE);
      }
      throw new ApiError(409, CANNOT_REMOVE_CAPTAIN_MESSAGE);
    }, TX_OPTIONS);
  }

  /**
   * SCRUM-153: `FOR SHARE` de la fila del equipo, primer lock de la
   * transacción (orden global Team → TeamMember → matches de dbLocks). Espera
   * al `FOR UPDATE` de un archivado en curso y lee el valor commiteado:
   * inexistente o archivado → 404, como el pre-chequeo. No bloquea a
   * aceptar/proponer partidos (también `FOR SHARE`).
   */
  private async lockActiveTeamShared(tx: Tx, teamId: string): Promise<void> {
    const [team] = await lockTeamsShared(tx, [teamId]);
    if (!team || team.archived) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
  }

  /**
   * UPDATE no-op (`capitan`→`capitan`) sobre la fila del solicitante: toma el
   * lock de fila y verifica, ya serializado, que siga siendo capitán (403 si
   * una transferencia concurrente lo degradó). Mismo patrón que el
   * `lockCaptainMembership` de matches (PR #6), duplicado a propósito.
   */
  private async lockCaptainMembership(tx: Tx, teamId: string, userId: string): Promise<void> {
    const locked = await tx.teamMember.updateMany({
      where: { teamId, userId, role: 'capitan' },
      data: { role: 'capitan' },
    });
    if (locked.count !== 1) {
      throw new ApiError(403, NOT_CAPTAIN_MESSAGE);
    }
  }

  private async requireMember(
    userId: string,
    teamId: string,
  ): Promise<{ team: TeamRow; role: string }> {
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
    return { team, role: membership.role };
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

/**
 * P2002 producido por el índice único parcial de capitán. Prisma 6 reporta
 * `meta.target = ["teamId"]` (verificado contra PG17); se acepta también el
 * nombre del índice por si una versión futura lo reporta así.
 */
function isCaptainIndexViolation(err: unknown): boolean {
  if (!isUniqueConstraintError(err)) {
    return false;
  }
  const target = (err as { meta?: { target?: unknown } }).meta?.target;
  if (Array.isArray(target)) {
    return target.length === 1 && target[0] === 'teamId';
  }
  return typeof target === 'string' && target.includes(CAPTAIN_INDEX_NAME);
}
