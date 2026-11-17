import type { FieldError } from '../../utils/httpError';
import { rejectUnknownQuery } from '../../utils/queryParams';
import { asRecord, type ValidationResult } from '../../utils/validation';

/**
 * SCRUM-170 · Validación del Muro. Shapes y límites EXACTOS del contrato
 * congelado (épica SCRUM-169, v1 2026-11-12):
 *   POST /api/posts  body { body: string 1..500, audience: { type: 'comuna'|'team', id }, matchId? }
 *   SCRUM-199: con `matchId`, `body` puede omitirse o ir vacío (se guarda ''); el
 *   servicio lo acepta solo si el partido está cerrado como jugado.
 *   GET  /api/posts  query filter=all|team|comunas, limit 1..50 (20), cursor opaco
 * Claves desconocidas (body, audience o query) → 400.
 */
export type AudienceType = 'comuna' | 'team';
export type FeedFilter = 'all' | 'team' | 'comunas';

export const AUDIENCE_TYPES: readonly AudienceType[] = ['comuna', 'team'];
export const FEED_FILTERS: readonly FeedFilter[] = ['all', 'team', 'comunas'];

export const POST_BODY_MAX_LENGTH = 500;
/** SCRUM-171: comentarios 1..300 (contrato). */
export const COMMENT_BODY_MAX_LENGTH = 300;
export const DEFAULT_FEED_LIMIT = 20;
export const MAX_FEED_LIMIT = 50;

/** Ids de cuid (posts, equipos, partidos) y slugs del catálogo de comunas. */
export const ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const LIMIT_PATTERN = /^\d{1,3}$/;
/** Cursor = base64url de `<createdAt ISO>|<id>`; tope defensivo de largo. */
const CURSOR_MAX_LENGTH = 200;
const CURSOR_PAYLOAD_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([a-zA-Z0-9_-]{1,64})$/;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export const UNKNOWN_FIELD_ERROR = 'Campo no reconocido';
export const BODY_ERROR = `El texto debe tener entre 1 y ${POST_BODY_MAX_LENGTH} caracteres`;
export const COMMENT_BODY_ERROR = `El comentario debe tener entre 1 y ${COMMENT_BODY_MAX_LENGTH} caracteres`;
export const AUDIENCE_ERROR = 'audience debe ser { type: "comuna" | "team", id }';
export const AUDIENCE_TYPE_ERROR = 'audience.type debe ser "comuna" o "team"';
export const AUDIENCE_ID_ERROR = 'audience.id es inválido';
export const MATCH_ID_ERROR = 'matchId es inválido';
export const FILTER_ERROR = 'filter debe ser "all", "team" o "comunas"';
export const LIMIT_ERROR = `El limit debe ser un entero entre 1 y ${MAX_FEED_LIMIT}`;
export const CURSOR_ERROR = 'El cursor es inválido';

export interface CreatePostInput {
  body: string;
  audience: { type: AudienceType; id: string };
  matchId: string | null;
}

export interface FeedCursor {
  createdAt: Date;
  id: string;
}

export interface FeedQuery {
  filter: FeedFilter;
  limit: number;
  cursor: FeedCursor | null;
}

export interface PageQuery {
  limit: number;
  cursor: FeedCursor | null;
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

function unknownKeys(record: Record<string, unknown>, allowed: readonly string[], prefix = ''): FieldError[] {
  return Object.keys(record)
    .filter((key) => !allowed.includes(key))
    .slice(0, 10)
    .map((key) => ({ field: `${prefix}${key.slice(0, 64)}`, message: UNKNOWN_FIELD_ERROR }));
}

/**
 * SCRUM-176: caracteres de control C0/C1 (incluye NUL, que Postgres rechaza con
 * 22021 → 500) salvo tab, salto de línea y retorno de carro, que se aceptaban.
 */
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;
/** SCRUM-176: overrides/embeddings (U+202A–U+202E) e isolates (U+2066–U+2069) bidi. */
const BIDI_CONTROLS = /[\u202A-\u202E\u2066-\u2069]/u;
/**
 * SCRUM-176: lo que no se ve. Espacios (`\s` incluye NBSP, U+2000–U+200A,
 * U+3000…), formato (Cf: ZWSP, ZWJ, LRM/RLM, U+2060, U+FEFF…), marcas
 * combinantes sueltas (Mn/Me, incluye selectores de variación) y rellenos que
 * se dibujan en blanco (Hangul filler, braille en blanco).
 */
const INVISIBLE_CHARS = /[\s\p{Cf}\p{Mn}\p{Me}\u115F\u1160\u3164\uFFA0\u2800]/gu;

/** true si el texto tiene al menos un carácter que se dibuja. */
export function hasVisibleChars(text: string): boolean {
  return text.replace(INVISIBLE_CHARS, '').length > 0;
}

/**
 * Texto de publicación o comentario: string, trim, 1..max caracteres. El largo
 * se cuenta en code points (como `varchar(n)` de Postgres), no en UTF-16.
 * SCRUM-176: rechaza también controles C0/C1 (NUL incluido), controles bidi y
 * textos sin ningún carácter visible. Los caracteres de formato DENTRO de un
 * texto visible (ZWJ de un emoji compuesto, LRM) se aceptan y cuentan.
 */
export function validateText(raw: unknown, max: number, message: string): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string') {
    return { errors: [{ field: 'body', message }], value: null };
  }
  const text = raw.trim();
  const length = Array.from(text).length;
  if (length < 1 || length > max || CONTROL_CHARS.test(text) || BIDI_CONTROLS.test(text) || !hasVisibleChars(text)) {
    return { errors: [{ field: 'body', message }], value: null };
  }
  return { errors: [], value: text };
}

function validateAudience(raw: unknown): { errors: FieldError[]; value: CreatePostInput['audience'] | null } {
  if (!isPlainObject(raw)) {
    return { errors: [{ field: 'audience', message: AUDIENCE_ERROR }], value: null };
  }
  const errors = unknownKeys(raw, ['type', 'id'], 'audience.');
  const type = raw.type;
  const id = raw.id;
  if (typeof type !== 'string' || !AUDIENCE_TYPES.includes(type as AudienceType)) {
    errors.push({ field: 'audience.type', message: AUDIENCE_TYPE_ERROR });
  }
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    errors.push({ field: 'audience.id', message: AUDIENCE_ID_ERROR });
  }
  if (errors.length > 0) {
    return { errors, value: null };
  }
  return { errors: [], value: { type: type as AudienceType, id: id as string } };
}

/** SCRUM-199: texto "vacío" de una publicación con partido: ausente, null o solo espacios (`trim`). */
function isBlankText(raw: unknown): boolean {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim().length === 0);
}

export function validateCreatePost(body: unknown): ValidationResult<CreatePostInput> {
  if (!isPlainObject(body)) {
    return { errors: [{ field: 'body', message: BODY_ERROR }], value: null };
  }
  const errors = unknownKeys(body, ['body', 'audience', 'matchId']);
  const audience = validateAudience(body.audience);
  let matchId: string | null = null;
  let matchIdValid = true;
  if (body.matchId !== undefined && body.matchId !== null) {
    if (typeof body.matchId !== 'string' || !ID_PATTERN.test(body.matchId)) {
      matchIdValid = false;
    } else {
      matchId = body.matchId;
    }
  }
  // SCRUM-199: con un partido adjunto el texto PUEDE venir vacío (ausente, null o
  // solo espacios → ''). El servicio solo lo acepta si el partido está cerrado
  // como jugado (publicación de resultado); con cualquier otro partido responde
  // el mismo 400 de `body`. Si trae texto, pasa por la MISMA validación (y
  // después por el filtro de groserías).
  const text =
    matchId !== null && isBlankText(body.body)
      ? { errors: [], value: '' }
      : validateText(body.body, POST_BODY_MAX_LENGTH, BODY_ERROR);
  errors.push(...text.errors, ...audience.errors);
  if (!matchIdValid) {
    errors.push({ field: 'matchId', message: MATCH_ID_ERROR });
  }
  if (errors.length > 0 || text.value === null || audience.value === null) {
    return { errors, value: null };
  }
  return { errors: [], value: { body: text.value, audience: audience.value, matchId } };
}

export function encodeCursor(cursor: FeedCursor): string {
  return Buffer.from(`${cursor.createdAt.toISOString()}|${cursor.id}`, 'utf8').toString('base64url');
}

/** Cursor opaco → { createdAt, id }; null si está corrupto (el caller responde 400). */
export function decodeCursor(raw: string): FeedCursor | null {
  if (raw.length === 0 || raw.length > CURSOR_MAX_LENGTH || !BASE64URL_PATTERN.test(raw)) {
    return null;
  }
  const payload = Buffer.from(raw, 'base64url').toString('utf8');
  const match = CURSOR_PAYLOAD_PATTERN.exec(payload);
  if (!match) {
    return null;
  }
  const createdAt = new Date(match[1]);
  // Rechaza fechas inexistentes (sin rollover): el ISO re-serializado debe ser idéntico.
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== match[1]) {
    return null;
  }
  return { createdAt, id: match[2] };
}

/** `limit` y `cursor` (compartidos por el feed y los comentarios de SCRUM-171). */
export function validatePageParams(record: Record<string, unknown>): { errors: FieldError[]; value: PageQuery | null } {
  const errors: FieldError[] = [];
  let limit = DEFAULT_FEED_LIMIT;
  if (record.limit !== undefined) {
    const raw = record.limit as string;
    const parsed = LIMIT_PATTERN.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_FEED_LIMIT) {
      errors.push({ field: 'limit', message: LIMIT_ERROR });
    } else {
      limit = parsed;
    }
  }
  let cursor: FeedCursor | null = null;
  if (record.cursor !== undefined) {
    cursor = decodeCursor(record.cursor as string);
    if (cursor === null) {
      errors.push({ field: 'cursor', message: CURSOR_ERROR });
    }
  }
  return errors.length > 0 ? { errors, value: null } : { errors: [], value: { limit, cursor } };
}

export function validateFeedQuery(query: unknown): ValidationResult<FeedQuery> {
  const shape = rejectUnknownQuery(query, ['filter', 'limit', 'cursor']);
  if (shape.length > 0) {
    return { errors: shape, value: null };
  }
  const record = asRecord(query);
  const errors: FieldError[] = [];
  let filter: FeedFilter = 'all';
  if (record.filter !== undefined) {
    if (!FEED_FILTERS.includes(record.filter as FeedFilter)) {
      errors.push({ field: 'filter', message: FILTER_ERROR });
    } else {
      filter = record.filter as FeedFilter;
    }
  }
  const page = validatePageParams(record);
  errors.push(...page.errors);
  if (errors.length > 0 || page.value === null) {
    return { errors, value: null };
  }
  return { errors: [], value: { filter, ...page.value } };
}

export interface CreateCommentInput {
  body: string;
}

/** SCRUM-171 · POST /api/posts/:postId/comments body { body: string 1..300 }; claves desconocidas → 400. */
export function validateCreateComment(body: unknown): ValidationResult<CreateCommentInput> {
  if (!isPlainObject(body)) {
    return { errors: [{ field: 'body', message: COMMENT_BODY_ERROR }], value: null };
  }
  const errors = unknownKeys(body, ['body']);
  const text = validateText(body.body, COMMENT_BODY_MAX_LENGTH, COMMENT_BODY_ERROR);
  errors.push(...text.errors);
  if (errors.length > 0 || text.value === null) {
    return { errors, value: null };
  }
  return { errors: [], value: { body: text.value } };
}

/** SCRUM-171 · GET /api/posts/:postId/comments?limit=&cursor= (mismo cursor opaco que el feed). */
export function validateCommentsQuery(query: unknown): ValidationResult<PageQuery> {
  const shape = rejectUnknownQuery(query, ['limit', 'cursor']);
  if (shape.length > 0) {
    return { errors: shape, value: null };
  }
  return validatePageParams(asRecord(query));
}
