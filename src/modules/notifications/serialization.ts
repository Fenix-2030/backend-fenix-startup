import { Prisma } from '@prisma/client';
import type { NotificationCategory, NotificationType } from './emitter';

/**
 * SCRUM-195 · Serialización de notificaciones: shape EXACTO de `Notification`
 * del contrato (épica SCRUM-192, §2). Allowlist explícita: de otras personas
 * solo sale `actor.name` (nunca id, email ni nada más).
 *
 * Las entidades referidas se muestran SOLO si el destinatario todavía puede
 * verlas con las reglas de su módulo; si no, van en `null`:
 * - `post` / `comment`: la publicación sigue visible para el usuario (es de una
 *   comuna suya o de un equipo que integra: la regla del feed).
 * - `match`: el usuario sigue siendo participante (owner o miembro de un equipo
 *   del partido: la regla de GET /api/matches/:id).
 * `team` lleva solo id y nombre (el nombre de un equipo ya es visible para
 * cualquier usuario con sesión en el buscador de rivales).
 */
export const EXCERPT_MAX_LENGTH = 80;

export interface NotificationView {
  id: string;
  type: NotificationType;
  category: NotificationCategory;
  read: boolean;
  createdAt: string;
  actor: { name: string } | null;
  actorCount: number;
  team: { id: string; name: string } | null;
  match: { id: string; homeTeamName: string; awayTeamName: string; startAt: string; venueName: string } | null;
  post: { id: string; excerpt: string } | null;
  comment: { id: string; excerpt: string } | null;
}

/** `select` único del listado: todo en UNA consulta (sin N+1), con la visibilidad del viewer. */
export function notificationViewSelect(viewerId: string) {
  return {
    id: true,
    type: true,
    category: true,
    readAt: true,
    createdAt: true,
    actorCount: true,
    actor: { select: { nombre: true } },
    team: { select: { id: true, name: true } },
    match: {
      select: {
        id: true,
        ownerId: true,
        startAt: true,
        venue: { select: { name: true } },
        teams: {
          select: {
            side: true,
            team: {
              select: { name: true, members: { where: { userId: viewerId }, select: { userId: true }, take: 1 } },
            },
          },
        },
      },
    },
    post: {
      select: {
        id: true,
        body: true,
        comuna: { select: { users: { where: { userId: viewerId }, select: { userId: true }, take: 1 } } },
        team: { select: { members: { where: { userId: viewerId }, select: { userId: true }, take: 1 } } },
      },
    },
    comment: { select: { id: true, body: true } },
  } satisfies Prisma.NotificationSelect;
}

export type NotificationRow = Prisma.NotificationGetPayload<{ select: ReturnType<typeof notificationViewSelect> }>;

/** Primeros 80 caracteres (code points) en una línea; "…" si se cortó. */
export function excerpt(text: string): string {
  const flat = text.replace(/\s+/gu, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > EXCERPT_MAX_LENGTH ? `${chars.slice(0, EXCERPT_MAX_LENGTH).join('').trimEnd()}…` : flat;
}

function toMatchRef(match: NonNullable<NotificationRow['match']>, viewerId: string): NotificationView['match'] {
  const participant = match.ownerId === viewerId || match.teams.some((link) => link.team.members.length > 0);
  if (!participant) {
    return null;
  }
  const nameOf = (side: string): string => match.teams.find((link) => link.side === side)?.team.name ?? '';
  return {
    id: match.id,
    // Contrato §3: el equipo que propuso es `home`.
    homeTeamName: nameOf('proponente'),
    awayTeamName: nameOf('rival'),
    startAt: match.startAt.toISOString(),
    venueName: match.venue.name,
  };
}

function postVisible(post: NonNullable<NotificationRow['post']>): boolean {
  return (post.comuna?.users.length ?? 0) > 0 || (post.team?.members.length ?? 0) > 0;
}

export function toNotificationView(row: NotificationRow, viewerId: string): NotificationView {
  const post = row.post && postVisible(row.post) ? row.post : null;
  return {
    id: row.id,
    type: row.type as NotificationType,
    category: row.category as NotificationCategory,
    read: row.readAt !== null,
    createdAt: row.createdAt.toISOString(),
    actor: row.actor ? { name: row.actor.nombre } : null,
    actorCount: row.actorCount,
    team: row.team ? { id: row.team.id, name: row.team.name } : null,
    match: row.match ? toMatchRef(row.match, viewerId) : null,
    post: post ? { id: post.id, excerpt: excerpt(post.body) } : null,
    comment: post && row.comment ? { id: row.comment.id, excerpt: excerpt(row.comment.body) } : null,
  };
}
