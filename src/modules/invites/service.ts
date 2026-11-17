import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { INVALID_SESSION_MESSAGE } from '../../middleware/requireAuth';
import { clock } from '../../utils/clock';
import { lockTeamForNoKeyUpdate, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { teamsComunas } from '../comunas/service';
import { notify } from '../notifications/emitter';
import {
  assertInviteUsable,
  generateInviteToken,
  inviteExpiresAt,
  inviteNotFound,
  slotsLeft,
  teamFull,
  TEAM_MAX_MEMBERS,
} from './rules';
import {
  toInviteLinkView,
  toJoinedView,
  toNextMatchView,
  type AcceptInviteView,
  type CaptainInviteView,
  type InviteLinkView,
  type PublicInviteView,
} from './serialization';

const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
const NOT_CAPTAIN_MESSAGE = 'Solo el capitán puede realizar esta acción';

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

export interface InvitesServiceOptions {
  /** Origen de la app web (sin path) con el que se arma `url` = `<origen>/i/<token>`. */
  appBaseUrl: string;
  /** Tope de plantel; default `TEAM_MAX_MEMBERS` (hoy `null` = sin tope). Inyectable para tests. */
  maxMembers?: number | null;
}

/** Evento "un jugador se unió por el enlace" (lo consume SCRUM-195: TEAM_MEMBER_JOINED). */
export interface MemberJoinedViaInviteEvent {
  teamId: string;
  userId: string;
  inviteLinkId: string;
  /**
   * Capitán ACTUAL del equipo (o `null` si no tiene), leído por `accept` bajo
   * el `FOR NO KEY UPDATE` del equipo. Viene en el evento para que el hook no
   * consulte ni bloquee nada (gate B7: el hook solo hace el INSERT).
   */
  captainUserId: string | null;
}

/**
 * Invitación por enlace (SCRUM-193). Autorización y carreras:
 * - Rutas del capitán: 404 plano si no soy miembro, el equipo no existe o está
 *   archivado (sin enumeración de equipos); 403 si soy miembro y no capitán.
 * - Crear/rotar: UNA transacción con `FOR NO KEY UPDATE` del equipo (orden
 *   global de dbLocks: Team → TeamMember → team_invite_links) y lock de mi
 *   capitanía; así hay a lo sumo un enlace sin anular por equipo (además lo
 *   garantiza el índice único parcial `team_invite_links_one_active_per_team`).
 * - Aceptar: UNA transacción con `FOR NO KEY UPDATE` del equipo. Bajo ese lock
 *   se re-verifican `archived`, la vigencia del enlace y los cupos, y recién
 *   ahí se inserta la membresía: ni un archivado (`FOR UPDATE`), ni una
 *   rotación o un "quitar miembro" (que anula el enlace bajo `FOR SHARE`), ni
 *   otra aceptación pueden colarse (hallazgo de la ronda 3 sobre `addMember`).
 *   NO se usa `FOR UPDATE`: chocaría con el `FOR KEY SHARE` de la FK de un
 *   `addMember` concurrente y cerraría un ciclo (deadlock 40P01; ver dbLocks).
 *   Ese `addMember` simultáneo del mismo usuario llega acá como P2002.
 */
export class InvitesService {
  private readonly appBaseUrl: string;
  private readonly maxMembers: number | null;

  constructor(options: InvitesServiceOptions) {
    this.appBaseUrl = options.appBaseUrl;
    this.maxMembers = options.maxMembers === undefined ? TEAM_MAX_MEMBERS : options.maxMembers;
  }

  /** Enlace vigente (o null) y quiénes entraron por enlace. Solo capitán. */
  async getForCaptain(userId: string, teamId: string): Promise<CaptainInviteView> {
    await this.requireCaptain(userId, teamId);
    const link = await prisma.teamInviteLink.findFirst({
      where: { teamId, revokedAt: null, expiresAt: { gt: clock.now() } },
    });
    const joined = await prisma.teamMember.findMany({
      where: { teamId, inviteLinkId: { not: null } },
      select: { userId: true, joinedAt: true, user: { select: { nombre: true } } },
      orderBy: [{ joinedAt: 'desc' }, { userId: 'asc' }],
    });
    return {
      link: link ? toInviteLinkView(link, this.appBaseUrl, await this.slotsLeftOf(prisma, teamId)) : null,
      joined: joined.map(toJoinedView),
    };
  }

  /** Devuelve el enlace vigente del equipo o crea uno (idempotente). Solo capitán. */
  async createOrGet(userId: string, teamId: string): Promise<InviteLinkView> {
    return this.ensureLink(userId, teamId, false);
  }

  /** Anula el enlace actual (deja de servir al commitear) y crea otro. Solo capitán. */
  async rotate(userId: string, teamId: string): Promise<InviteLinkView> {
    return this.ensureLink(userId, teamId, true);
  }

  private async ensureLink(userId: string, teamId: string, rotate: boolean): Promise<InviteLinkView> {
    await this.requireCaptain(userId, teamId);
    return prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const team = await lockTeamForNoKeyUpdate(tx, teamId);
      if (!team || team.archived) {
        throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
      }
      await this.lockCaptainMembership(tx, teamId, userId);
      const now = clock.now();
      const current = await tx.teamInviteLink.findFirst({ where: { teamId, revokedAt: null } });
      if (current && !rotate && current.expiresAt.getTime() > now.getTime()) {
        return toInviteLinkView(current, this.appBaseUrl, await this.slotsLeftOf(tx, teamId));
      }
      if (current) {
        // Rotación, o reemplazo de uno vencido: se anula ANTES de crear (índice único parcial).
        await tx.teamInviteLink.update({ where: { id: current.id }, data: { revokedAt: now } });
      }
      const created = await tx.teamInviteLink.create({
        data: {
          teamId,
          token: generateInviteToken(),
          createdById: userId,
          createdAt: now,
          expiresAt: inviteExpiresAt(now),
        },
      });
      return toInviteLinkView(created, this.appBaseUrl, await this.slotsLeftOf(tx, teamId));
    }, TX_OPTIONS);
  }

  /**
   * Vista pública (sin sesión) de la invitación. Solo datos del equipo, el
   * nombre del capitán y el próximo partido confirmado: nada de correos ni de
   * jugadores. Errores: los del contrato (404 / 410 / 409).
   */
  async getPublic(token: string): Promise<PublicInviteView> {
    const link = await prisma.teamInviteLink.findUnique({ where: { token }, include: { team: true } });
    if (!link || link.team.archived) {
      throw inviteNotFound();
    }
    const now = clock.now();
    assertInviteUsable(link, now);
    const teamId = link.teamId;
    const memberCount = await prisma.teamMember.count({ where: { teamId } });
    const slots = slotsLeft(this.maxMembers, memberCount);
    if (slots === 0) {
      throw teamFull();
    }
    const captain = await prisma.teamMember.findFirst({
      where: { teamId, role: 'capitan' },
      select: { user: { select: { nombre: true } } },
    });
    const comunas = [...(await teamsComunas(prisma, [teamId])).values()].flat();
    const nextMatch = await prisma.match.findFirst({
      where: { status: 'confirmado', startAt: { gt: now }, teams: { some: { teamId } } },
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      select: {
        startAt: true,
        venue: { select: { name: true } },
        teams: { select: { teamId: true, team: { select: { name: true } } } },
      },
    });
    return {
      team: {
        id: link.team.id,
        name: link.team.name,
        sport: link.team.sport,
        comuna: comunas[0]?.nombre ?? null,
        memberCount,
        maxMembers: this.maxMembers,
      },
      invitedBy: { name: captain?.user.nombre ?? '' },
      nextMatch: toNextMatchView(nextMatch, teamId),
      expiresAt: link.expiresAt.toISOString(),
      slotsLeft: slots,
    };
  }

  /**
   * Acepta la invitación: agrega al usuario como `jugador`. Idempotente
   * (`alreadyMember: true` si ya era miembro, sin escribir). Orden bajo el
   * `FOR NO KEY UPDATE` del equipo: archivado → 404; vencido/anulado → 410; ya
   * miembro → 200; sin cupos → 409; si no, alta con `inviteLinkId`.
   */
  async accept(userId: string, token: string): Promise<AcceptInviteView> {
    const found = await prisma.teamInviteLink.findUnique({ where: { token }, select: { id: true, teamId: true } });
    if (!found) {
      throw inviteNotFound();
    }
    const { id: inviteLinkId, teamId } = found;
    let joined: boolean;
    try {
      joined = await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        const team = await lockTeamForNoKeyUpdate(tx, teamId);
        if (!team || team.archived) {
          throw inviteNotFound();
        }
        // Se relee bajo el lock: una rotación (o un quitar-miembro, que anula el enlace) ya commiteó o espera.
        const link = await tx.teamInviteLink.findUnique({ where: { id: inviteLinkId } });
        if (!link) {
          throw inviteNotFound();
        }
        assertInviteUsable(link, clock.now());
        const membership = await tx.teamMember.findUnique({ where: { teamId_userId: { teamId, userId } } });
        if (membership) {
          return false;
        }
        if (this.maxMembers !== null) {
          const memberCount = await tx.teamMember.count({ where: { teamId } });
          if (memberCount >= this.maxMembers) {
            throw teamFull();
          }
        }
        const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
        if (!user) {
          throw new ApiError(401, INVALID_SESSION_MESSAGE); // token de una cuenta que ya no existe
        }
        await tx.teamMember.create({ data: { teamId, userId, role: 'jugador', inviteLinkId } });
        // Lectura SIMPLE (sin FOR UPDATE/SHARE) del capitán vigente: transferir la capitanía toma
        // `FOR SHARE` del equipo, que choca con nuestro `FOR NO KEY UPDATE`, así que no cambia acá.
        const captain = await tx.teamMember.findFirst({
          where: { teamId, role: 'capitan' },
          select: { userId: true },
        });
        await this.onMemberJoined(tx, { teamId, userId, inviteLinkId, captainUserId: captain?.userId ?? null });
        return true;
      }, TX_OPTIONS);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        // `addMember` del capitán (INSERT sin lock del equipo) commiteó al mismo usuario mientras
        // esperábamos su tupla en el índice único: ya es miembro (entró por addMember, no por el enlace).
        return { teamId, alreadyMember: true };
      }
      throw err;
    }
    return { teamId, alreadyMember: !joined };
  }

  /**
   * SCRUM-195 · TEAM_MEMBER_JOINED (épica SCRUM-192). Se llama DENTRO de la
   * transacción de la aceptación, justo después del alta real (nunca en
   * `alreadyMember` ni en la rama P2002): la notificación se inserta con el
   * mismo `tx`, así que o quedan el alta y el aviso, o ninguno (si esto lanza,
   * se revierte el alta y el usuario puede reintentar).
   * Gate de locks (B7): SOLO un INSERT en `notifications`; ni lecturas ni
   * locks nuevos. El capitán llega en el evento. Las FKs del INSERT toman
   * `FOR KEY SHARE` del equipo (ya lo tenemos con `FOR NO KEY UPDATE`: no
   * espera), del usuario que entra (ya lo tomó el alta) y del usuario capitán
   * (en `users` nadie toma `FOR UPDATE`: solo `FOR NO KEY UPDATE`, compatible).
   * Nunca se notifica al propio actor (lo garantiza `notify`).
   * `addMember` (alta manual del capitán) NO notifica: quien agrega es el
   * capitán, el único destinatario de este tipo.
   */
  protected async onMemberJoined(tx: Tx, event: MemberJoinedViaInviteEvent): Promise<void> {
    if (event.captainUserId === null) {
      return;
    }
    await notify(tx, {
      userId: event.captainUserId,
      type: 'TEAM_MEMBER_JOINED',
      actorId: event.userId,
      teamId: event.teamId,
    });
  }

  private async slotsLeftOf(db: Tx | typeof prisma, teamId: string): Promise<number | null> {
    if (this.maxMembers === null) {
      return null;
    }
    return slotsLeft(this.maxMembers, await db.teamMember.count({ where: { teamId } }));
  }

  /** Mismo patrón que teams/matches (duplicado a propósito): UPDATE no-op que bloquea y re-verifica la capitanía. */
  private async lockCaptainMembership(tx: Tx, teamId: string, userId: string): Promise<void> {
    const locked = await tx.teamMember.updateMany({
      where: { teamId, userId, role: 'capitan' },
      data: { role: 'capitan' },
    });
    if (locked.count !== 1) {
      throw new ApiError(403, NOT_CAPTAIN_MESSAGE);
    }
  }

  /** 404 si no soy miembro (o no existe) · 403 si no soy capitán · 404 si archivado. Igual que teams. */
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
    if (!team || team.archived) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';
}
