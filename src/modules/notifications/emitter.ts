import { Prisma } from '@prisma/client';
import { clock } from '../../utils/clock';

/**
 * SCRUM-195 · Emisión de notificaciones (contrato congelado de la épica
 * SCRUM-192, §2). ÚNICO punto que escribe en `notifications`.
 *
 * Uso: llamar a `notify(tx, …)` DENTRO de la interactive transaction del
 * evento (la que ya abrió el flujo). Así la notificación y el evento se
 * confirman o se deshacen juntos: no se pierden ni se duplican, y una falla al
 * notificar no deja el evento a medias.
 *
 * Reglas que garantiza este módulo (los flujos no las repiten):
 * - Nunca se notifica al propio actor (`userId === actorId` → no escribe).
 * - `category` se deriva de `type` (tabla del contrato).
 * - POST_CHEER es AGRUPADA: una fila por (destinatario, publicación) con
 *   `actorCount` y el último actor; un "¡Vamos!" nuevo la deja sin leer y la
 *   sube al inicio de la lista. `actorCount` se RECUENTA desde `post_cheers`
 *   bajo lock de la publicación (nunca se suma ni se resta a ciegas), así que
 *   no hay contadores negativos ni desfasados por carreras.
 */
export type NotificationType =
  | 'CHALLENGE_RECEIVED'
  | 'CHALLENGE_ACCEPTED'
  | 'CHALLENGE_DECLINED'
  | 'RESULT_PENDING'
  | 'RESULT_CONFIRMED'
  | 'RESULT_DISPUTED'
  | 'POST_COMMENT'
  | 'POST_CHEER'
  | 'TEAM_MEMBER_JOINED';

export type NotificationCategory = 'partidos' | 'muro' | 'equipo';

export const NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = ['partidos', 'muro', 'equipo'];

/** Tabla `type` → `category` del contrato. */
export const NOTIFICATION_CATEGORY_BY_TYPE: Record<NotificationType, NotificationCategory> = {
  CHALLENGE_RECEIVED: 'partidos',
  CHALLENGE_ACCEPTED: 'partidos',
  CHALLENGE_DECLINED: 'partidos',
  RESULT_PENDING: 'partidos',
  RESULT_CONFIRMED: 'partidos',
  RESULT_DISPUTED: 'partidos',
  POST_COMMENT: 'muro',
  POST_CHEER: 'muro',
  TEAM_MEMBER_JOINED: 'equipo',
};

export const NOTIFICATION_TYPES = Object.keys(NOTIFICATION_CATEGORY_BY_TYPE) as NotificationType[];

/** Cliente de una interactive transaction de Prisma. */
export type NotifyTx = Prisma.TransactionClient;

export interface NotifyInput {
  /** Destinatario. */
  userId: string;
  type: NotificationType;
  /** Quien originó el evento; `null`/omitido si no hay (p. ej. RESULT_PENDING). */
  actorId?: string | null;
  /** Entidades referidas (las que apliquen al tipo). */
  teamId?: string | null;
  matchId?: string | null;
  postId?: string | null;
  commentId?: string | null;
}

/**
 * Crea la notificación dentro de `tx`. Devuelve su id, o `null` si no
 * correspondía notificar (el destinatario es el actor, o la publicación de un
 * POST_CHEER ya no existe). Los errores de base se propagan: la transacción
 * del evento hace rollback completo.
 */
export async function notify(tx: NotifyTx, input: NotifyInput): Promise<{ id: string } | null> {
  if (!NOTIFICATION_TYPES.includes(input.type)) {
    throw new Error(`notify: tipo de notificación no soportado: ${String(input.type)}`);
  }
  const actorId = input.actorId ?? null;
  if (actorId !== null && actorId === input.userId) {
    return null;
  }
  if (input.type === 'POST_CHEER') {
    if (!input.postId || actorId === null) {
      throw new Error('notify: POST_CHEER requiere postId y actorId');
    }
    return syncCheerGroup(tx, { userId: input.userId, postId: input.postId, cheeredBy: actorId });
  }
  const created = await tx.notification.create({
    data: {
      userId: input.userId,
      type: input.type,
      category: NOTIFICATION_CATEGORY_BY_TYPE[input.type],
      actorId,
      teamId: input.teamId ?? null,
      matchId: input.matchId ?? null,
      postId: input.postId ?? null,
      commentId: input.commentId ?? null,
    },
    select: { id: true },
  });
  return { id: created.id };
}

/**
 * Notifica al capitán ACTUAL del equipo (a lo sumo uno: índice único parcial
 * `team_members_one_captain_per_team`). `null` si el equipo no tiene capitán o
 * si el capitán es el propio actor. No toma locks sobre la membresía.
 */
export async function notifyTeamCaptain(
  tx: NotifyTx,
  captainOfTeamId: string,
  event: Omit<NotifyInput, 'userId'>,
): Promise<{ id: string } | null> {
  const captain = await tx.teamMember.findFirst({
    where: { teamId: captainOfTeamId, role: 'capitan' },
    select: { userId: true },
  });
  if (!captain) {
    return null;
  }
  return notify(tx, { ...event, userId: captain.userId });
}

/**
 * Quitar un "¡Vamos!": recalcula la notificación agrupada del autor. Si ya no
 * queda ningún "¡Vamos!" de otra persona, la notificación se borra; si quedan,
 * se corrigen `actorCount` y el último actor SIN cambiar si estaba leída ni su
 * posición en la lista. Llamar dentro de la transacción que borró el cheer.
 */
export async function retractCheer(tx: NotifyTx, input: { userId: string; postId: string }): Promise<void> {
  await syncCheerGroup(tx, { userId: input.userId, postId: input.postId, cheeredBy: null });
}

/** SQL del lock de la publicación (lo emula tests/helpers/prismaMock.ts). */
function lockPostSql(postId: string): Prisma.Sql {
  return Prisma.sql`SELECT "id" FROM "posts" WHERE "id" = ${postId} FOR NO KEY UPDATE`;
}

/**
 * Deja la notificación agrupada de (destinatario, publicación) coherente con
 * `post_cheers`. El lock `FOR NO KEY UPDATE` de la publicación serializa los
 * cheers/uncheers concurrentes de ESE post: el recuento que sigue (sentencia
 * nueva en READ COMMITTED) ya ve lo confirmado por la transacción anterior.
 * No bloquea lecturas ni las FKs de comentarios/cheers (FOR KEY SHARE).
 */
async function syncCheerGroup(
  tx: NotifyTx,
  input: { userId: string; postId: string; cheeredBy: string | null },
): Promise<{ id: string } | null> {
  const locked = await tx.$queryRaw<{ id: string }[]>(lockPostSql(input.postId));
  if (locked.length === 0) {
    return null;
  }
  // "¡Vamos!" de otras personas: el del propio destinatario no cuenta.
  const others: Prisma.PostCheerWhereInput = { postId: input.postId, userId: { not: input.userId } };
  const actorCount = await tx.postCheer.count({ where: others });
  const existing = await tx.notification.findFirst({
    where: { userId: input.userId, postId: input.postId, type: 'POST_CHEER' },
    select: { id: true },
  });
  if (actorCount === 0) {
    if (existing) {
      await tx.notification.deleteMany({ where: { id: existing.id } });
    }
    return null;
  }
  if (input.cheeredBy !== null) {
    const data = { actorId: input.cheeredBy, actorCount, readAt: null, createdAt: clock.now() };
    if (existing) {
      await tx.notification.update({ where: { id: existing.id }, data });
      return existing;
    }
    const created = await tx.notification.create({
      data: {
        ...data,
        userId: input.userId,
        type: 'POST_CHEER',
        category: NOTIFICATION_CATEGORY_BY_TYPE.POST_CHEER,
        postId: input.postId,
      },
      select: { id: true },
    });
    return { id: created.id };
  }
  if (!existing) {
    return null;
  }
  const latest = await tx.postCheer.findFirst({
    where: others,
    orderBy: [{ createdAt: 'desc' }, { userId: 'desc' }],
    select: { userId: true },
  });
  await tx.notification.update({
    where: { id: existing.id },
    data: { actorCount, actorId: latest?.userId ?? null },
  });
  return existing;
}
