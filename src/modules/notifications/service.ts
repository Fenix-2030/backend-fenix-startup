import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { clock } from '../../utils/clock';
import { encodeCursor } from '../posts/validation';
import { NOTIFICATION_CATEGORIES, type NotificationCategory } from './emitter';
import { notificationViewSelect, toNotificationView, type NotificationView } from './serialization';
import type { ListNotificationsQuery, MarkReadInput } from './validation';

export interface NotificationsPage {
  items: NotificationView[];
  nextCursor: string | null;
}

export interface UnreadCount {
  total: number;
  byCategory: Record<NotificationCategory, number>;
}

/**
 * SCRUM-195 · Lectura de notificaciones. TODA consulta lleva `userId` del
 * usuario autenticado en el `where`: nadie lee ni marca notificaciones ajenas.
 * La escritura de filas nuevas vive en ./emitter.ts.
 */
export class NotificationsService {
  /** Más nuevas primero (createdAt desc, id desc), paginado por cursor. */
  async list(userId: string, query: ListNotificationsQuery): Promise<NotificationsPage> {
    const conditions: Prisma.NotificationWhereInput[] = [{ userId }];
    if (query.category !== null) {
      conditions.push({ category: query.category });
    }
    if (query.cursor) {
      conditions.push({
        OR: [
          { createdAt: { lt: query.cursor.createdAt } },
          { createdAt: query.cursor.createdAt, id: { lt: query.cursor.id } },
        ],
      });
    }
    const rows = await prisma.notification.findMany({
      where: { AND: conditions },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: notificationViewSelect(userId),
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > query.limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null;
    return { items: page.map((row) => toNotificationView(row, userId)), nextCursor };
  }

  async unreadCount(userId: string): Promise<UnreadCount> {
    const groups = await prisma.notification.groupBy({
      by: ['category'],
      where: { userId, readAt: null },
      _count: { _all: true },
    });
    const byCategory: Record<NotificationCategory, number> = { partidos: 0, muro: 0, equipo: 0 };
    for (const group of groups) {
      if (NOTIFICATION_CATEGORIES.includes(group.category as NotificationCategory)) {
        byCategory[group.category as NotificationCategory] = group._count._all;
      }
    }
    return { total: byCategory.partidos + byCategory.muro + byCategory.equipo, byCategory };
  }

  /**
   * Marca como leídas todas las del usuario o las de `ids`. Idempotente: solo
   * toca las sin leer; ids ajenos o inexistentes no cambian nada y no se
   * distinguen en la respuesta (no revela si un id existe).
   */
  async markRead(userId: string, input: MarkReadInput): Promise<void> {
    if (input.ids !== null && input.ids.length === 0) {
      return;
    }
    await prisma.notification.updateMany({
      where: { userId, readAt: null, ...(input.ids !== null ? { id: { in: input.ids } } : {}) },
      data: { readAt: clock.now() },
    });
  }
}
