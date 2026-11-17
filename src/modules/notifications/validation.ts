import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import { asRecord, type ValidationResult } from '../../utils/validation';
import { ID_PATTERN, validatePageParams, type FeedCursor } from '../posts/validation';
import { NOTIFICATION_CATEGORIES, type NotificationCategory } from './emitter';

/**
 * SCRUM-195 · Validación de notificaciones (contrato de la épica SCRUM-192, §2):
 *   GET  /api/notifications?cursor=&limit=&category=   limit 1..50 (20), cursor opaco
 *   POST /api/notifications/read  body { ids?: string[] }
 * Claves o parámetros desconocidos → 400. `limit` y `cursor` usan el mismo
 * formato que el feed del Muro.
 */
export const ALL_CATEGORIES_TOKEN = 'todas';
export const MAX_READ_IDS = 100;

export const CATEGORY_ERROR = 'category debe ser "todas", "partidos", "muro" o "equipo"';
export const IDS_ERROR = `ids debe ser una lista de hasta ${MAX_READ_IDS} ids de notificación`;
export const READ_BODY_ERROR = 'El body debe ser un objeto { ids? }';
export const UNKNOWN_FIELD_ERROR = 'Campo no reconocido';

export interface ListNotificationsQuery {
  /** `null` = todas. */
  category: NotificationCategory | null;
  limit: number;
  cursor: FeedCursor | null;
}

export function validateListQuery(query: unknown): ValidationResult<ListNotificationsQuery> {
  const shape = rejectUnknownQuery(query, ['category', 'limit', 'cursor']);
  if (shape.length > 0) {
    return { errors: shape, value: null };
  }
  const record = asRecord(query);
  const errors: FieldError[] = [];
  let category: NotificationCategory | null = null;
  if (record.category !== undefined && record.category !== ALL_CATEGORIES_TOKEN) {
    if (!NOTIFICATION_CATEGORIES.includes(record.category as NotificationCategory)) {
      errors.push({ field: 'category', message: CATEGORY_ERROR });
    } else {
      category = record.category as NotificationCategory;
    }
  }
  const page = validatePageParams(record);
  errors.push(...page.errors);
  if (errors.length > 0 || page.value === null) {
    return { errors, value: null };
  }
  return { errors: [], value: { category, ...page.value } };
}

export interface MarkReadInput {
  /** `null` = todas las del usuario. Lista vacía = ninguna. */
  ids: string[] | null;
}

/**
 * Body ausente o `{}` → todas. `ids: []` NO significa "todas": no marca nada
 * (un cliente que filtra y se queda sin ids no debe marcar todo por error).
 */
export function validateMarkRead(body: unknown): ValidationResult<MarkReadInput> {
  if (body === undefined || body === null) {
    return { errors: [], value: { ids: null } };
  }
  if (typeof body !== 'object' || Array.isArray(body)) {
    return { errors: [{ field: 'body', message: READ_BODY_ERROR }], value: null };
  }
  const record = body as Record<string, unknown>;
  const errors: FieldError[] = Object.keys(record)
    .filter((key) => key !== 'ids')
    .slice(0, 10)
    .map((key) => ({ field: key.slice(0, 64), message: UNKNOWN_FIELD_ERROR }));
  let ids: string[] | null = null;
  if (record.ids !== undefined) {
    const raw = record.ids;
    if (
      !Array.isArray(raw) ||
      raw.length > MAX_READ_IDS ||
      !raw.every((id) => typeof id === 'string' && ID_PATTERN.test(id))
    ) {
      errors.push({ field: 'ids', message: IDS_ERROR });
    } else {
      ids = [...new Set(raw as string[])];
    }
  }
  if (errors.length > 0) {
    return { errors, value: null };
  }
  return { errors: [], value: { ids } };
}
