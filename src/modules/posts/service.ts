import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { lockMembershipShared, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { notify, retractCheer } from '../notifications/emitter';
import { containsOffensiveContent } from './profanity';
import {
  canDeleteComment,
  canDeletePost,
  commentViewSelect,
  postViewSelect,
  toCommentView,
  toPostView,
  type CommentView,
  type PostView,
} from './serialization';
import {
  BODY_ERROR,
  encodeCursor,
  type CreateCommentInput,
  type CreatePostInput,
  type FeedCursor,
  type FeedQuery,
  type PageQuery,
} from './validation';

/** Texto EXACTO del contrato (el frontend lo muestra tal cual). */
export const OFFENSIVE_CONTENT_MESSAGE =
  'Eso no se publica. Se comenta como en la cancha: con respeto y sin funar a nadie.';
export const OFFENSIVE_CONTENT_CODE = 'OFFENSIVE_CONTENT';
export const NOT_IN_AUDIENCE_CODE = 'NOT_IN_AUDIENCE';
export const NOT_IN_AUDIENCE_MESSAGE = 'Solo puedes publicar en tus comunas o en equipos activos que integras';
export const POST_NOT_FOUND_MESSAGE = 'Publicación no encontrada';
export const MATCH_NOT_FOUND_MESSAGE = 'Partido no encontrado';
/** SCRUM-199: códigos y textos del partido adjunto (van en `errors[0].code`). */
export const MATCH_NOT_PLAYED_CODE = 'MATCH_NOT_PLAYED';
export const MATCH_NOT_PLAYED_MESSAGE =
  'Este partido no se puede adjuntar: se cerró como no jugado o los marcadores no coinciden';
/** Mismo texto que la ruta usa para los 400 de validación. */
export const POST_INVALID_MESSAGE = 'Datos de publicación inválidos';
export const NOT_MATCH_CAPTAIN_CODE = 'NOT_MATCH_CAPTAIN';
export const NOT_MATCH_CAPTAIN_MESSAGE = 'Solo los capitanes de los dos equipos pueden publicar este resultado';
export const CANNOT_DELETE_POST_MESSAGE = 'Solo el autor o el capitán del equipo pueden borrar esta publicación';
export const COMMENT_NOT_FOUND_MESSAGE = 'Comentario no encontrado';
export const CANNOT_DELETE_COMMENT_MESSAGE = 'Solo el autor del comentario o de la publicación pueden borrarlo';

/** 422 OFFENSIVE_CONTENT del contrato. No dice qué palabra gatilló el bloqueo. */
export function assertNotOffensive(text: string): void {
  if (containsOffensiveContent(text)) {
    throw new ApiError(422, OFFENSIVE_CONTENT_MESSAGE, [
      { field: 'body', code: OFFENSIVE_CONTENT_CODE, message: OFFENSIVE_CONTENT_MESSAGE },
    ]);
  }
}

export interface Audience {
  comunaIds: string[];
  teamIds: string[];
}

export interface FeedPage {
  items: PostView[];
  nextCursor: string | null;
}

export interface CommentsPage {
  items: CommentView[];
  nextCursor: string | null;
}

export interface CheerState {
  cheersCount: number;
  cheeredByMe: boolean;
}

/** P2003 = violación de FK: la publicación se borró entre la lectura y la escritura. */
function isForeignKeyViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2003';
}

/**
 * Regla ÚNICA de visibilidad del contrato, como `where` de Prisma: el post es
 * de una comuna del usuario o de un equipo del que es miembro. Las listas
 * salen de dos consultas acotadas (≤ 5 comunas por usuario; sus equipos).
 */
export function visibilityWhere(audience: Audience, filter: FeedQuery['filter'] = 'all'): Prisma.PostWhereInput {
  const byComuna: Prisma.PostWhereInput = { comunaId: { in: audience.comunaIds } };
  const byTeam: Prisma.PostWhereInput = { teamId: { in: audience.teamIds } };
  if (filter === 'team') {
    return byTeam;
  }
  if (filter === 'comunas') {
    return byComuna;
  }
  return { OR: [byComuna, byTeam] };
}

/** SCRUM-171: posición estrictamente posterior al cursor en el orden (createdAt asc, id asc). */
export function afterCommentCursorWhere(cursor: FeedCursor): Prisma.PostCommentWhereInput {
  return {
    OR: [
      { createdAt: { gt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { gt: cursor.id } },
    ],
  };
}

/** Posición estrictamente posterior al cursor en el orden (createdAt desc, id desc). */
export function afterCursorWhere(cursor: FeedCursor): Prisma.PostWhereInput {
  return {
    OR: [
      { createdAt: { lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { lt: cursor.id } },
    ],
  };
}

export class PostsService {
  /** Comunas y equipos del usuario: la entrada de la regla de visibilidad. */
  async audienceOf(userId: string): Promise<Audience> {
    const [comunas, memberships] = await Promise.all([
      prisma.userComuna.findMany({ where: { userId }, select: { comunaId: true } }),
      prisma.teamMember.findMany({ where: { userId }, select: { teamId: true } }),
    ]);
    return {
      comunaIds: comunas.map((c) => c.comunaId),
      teamIds: memberships.map((m) => m.teamId),
    };
  }

  async list(userId: string, query: FeedQuery): Promise<FeedPage> {
    const audience = await this.audienceOf(userId);
    const conditions: Prisma.PostWhereInput[] = [visibilityWhere(audience, query.filter)];
    if (query.cursor) {
      conditions.push(afterCursorWhere(query.cursor));
    }
    const rows = await prisma.post.findMany({
      where: { AND: conditions },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: postViewSelect(userId),
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > query.limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null;
    return { items: page.map((row) => toPostView(row, userId)), nextCursor };
  }

  /**
   * POST /api/posts. Orden de chequeos: 400 (validación, en la ruta) → 422
   * OFFENSIVE_CONTENT → 403 NOT_IN_AUDIENCE (reglas del muro, iguales con o
   * sin partido) → partido adjunto (`attachmentOf`).
   * Partido adjunto, dos casos (SCRUM-199 conserva "Adjuntar partido" de SCRUM-170/180):
   * - NO cerrado (propuesto, confirmado próximo o terminado sin cerrar,
   *   rechazado, cancelado): regla de siempre, basta ser miembro de uno de sus
   *   equipos; el texto es obligatorio. Un partido EN DISPUTA (dos reportes
   *   distintos sin cierre) se rechaza con 422 MATCH_NOT_PLAYED.
   * - Cerrado como JUGADO (publicación de resultado): solo un capitán ACTUAL de
   *   uno de los dos equipos; el texto es opcional. Se crea en UNA transacción
   *   que bloquea (FOR SHARE) la membresía de capitán y relee el cierre.
   * - Cerrado como "no se jugó": 422 MATCH_NOT_PLAYED.
   */
  async create(userId: string, input: CreatePostInput): Promise<PostView> {
    if (input.body.length > 0) {
      assertNotOffensive(input.body);
    }
    await this.assertCanPublishIn(userId, input.audience);
    const data: Prisma.PostUncheckedCreateInput = {
      authorId: userId,
      body: input.body,
      audienceType: input.audience.type,
      comunaId: input.audience.type === 'comuna' ? input.audience.id : null,
      teamId: input.audience.type === 'team' ? input.audience.id : null,
      matchId: input.matchId,
    };
    const attachment = input.matchId === null ? null : await this.attachmentOf(userId, input.matchId);
    if (attachment === null || attachment.kind === 'upcoming') {
      if (input.body.length === 0) {
        // El texto solo es opcional en una publicación de resultado (partido jugado).
        throw new ApiError(400, POST_INVALID_MESSAGE, [{ field: 'body', message: BODY_ERROR }]);
      }
      const created = await prisma.post.create({ data, select: postViewSelect(userId) });
      return toPostView(created, userId);
    }
    const matchId = input.matchId as string;
    const captainTeamIds = attachment.captainTeamIds;
    const created = await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      // Orden global de locks (src/utils/dbLocks.ts): TeamMember → matches. Mi
      // membresía queda en FOR SHARE hasta el COMMIT: una destitución concurrente
      // espera, y una ya commiteada se lee acá (→ 403).
      let stillCaptain = false;
      for (const teamId of captainTeamIds) {
        const membership = await lockMembershipShared(tx, teamId, userId);
        stillCaptain ||= membership?.role === 'capitan';
      }
      if (!stillCaptain) {
        throw notMatchCaptainError();
      }
      // Un cierre es terminal (SCRUM-197): releerlo acá basta. El INSERT toma FOR
      // KEY SHARE sobre la fila del partido (FK), compatible con el cierre.
      const match = await tx.match.findUnique({ where: { id: matchId }, select: { closureStatus: true } });
      if (!match) {
        throw matchNotFoundError();
      }
      if (match.closureStatus !== 'jugado') {
        throw matchNotPlayedError();
      }
      return tx.post.create({ data, select: postViewSelect(userId) });
    }, TX_OPTIONS);
    return toPostView(created, userId);
  }

  /**
   * SCRUM-195 · GET /:postId — una publicación con la forma de un ítem del feed;
   * 404 si no existe o no es visible para el usuario (misma regla que el feed).
   */
  async getOne(userId: string, postId: string): Promise<PostView> {
    const audience = await this.audienceOf(userId);
    const row = await prisma.post.findFirst({
      where: { AND: [{ id: postId }, visibilityWhere(audience)] },
      select: postViewSelect(userId),
    });
    if (!row) {
      throw new ApiError(404, POST_NOT_FOUND_MESSAGE);
    }
    return toPostView(row, userId);
  }

  async remove(userId: string, postId: string): Promise<void> {
    const audience = await this.audienceOf(userId);
    const post = await prisma.post.findFirst({
      where: { AND: [{ id: postId }, visibilityWhere(audience)] },
      select: {
        authorId: true,
        audienceType: true,
        team: { select: { members: { where: { userId, role: 'capitan' }, select: { userId: true } } } },
      },
    });
    if (!post) {
      throw new ApiError(404, POST_NOT_FOUND_MESSAGE);
    }
    if (!canDeletePost(post, userId)) {
      throw new ApiError(403, CANNOT_DELETE_POST_MESSAGE);
    }
    const { count } = await prisma.post.deleteMany({ where: { id: postId } });
    if (count === 0) {
      // Otro request lo borró entre la lectura y el delete.
      throw new ApiError(404, POST_NOT_FOUND_MESSAGE);
    }
  }

  /**
   * SCRUM-171: la publicación si es VISIBLE para el usuario (misma regla que el
   * feed); si no, 404 (nunca 403) para todas las rutas /:postId/….
   */
  async visiblePost(userId: string, postId: string): Promise<{ id: string; authorId: string }> {
    const audience = await this.audienceOf(userId);
    const post = await prisma.post.findFirst({
      where: { AND: [{ id: postId }, visibilityWhere(audience)] },
      select: { id: true, authorId: true },
    });
    if (!post) {
      throw new ApiError(404, POST_NOT_FOUND_MESSAGE);
    }
    return post;
  }

  /**
   * PUT /:postId/cheer — idempotente: la PK (postId, userId) + skipDuplicates absorben repetidos y carreras.
   * SCRUM-195: si el "¡Vamos!" es NUEVO, la notificación agrupada del autor se actualiza en la misma
   * transacción (un PUT repetido no vuelve a notificar).
   */
  async cheer(userId: string, postId: string): Promise<CheerState> {
    const post = await this.visiblePost(userId, postId);
    try {
      await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        const { count } = await tx.postCheer.createMany({ data: [{ postId, userId }], skipDuplicates: true });
        if (count > 0) {
          await notify(tx, { userId: post.authorId, type: 'POST_CHEER', actorId: userId, postId });
        }
      }, TX_OPTIONS);
    } catch (err) {
      if (isForeignKeyViolation(err)) {
        throw new ApiError(404, POST_NOT_FOUND_MESSAGE);
      }
      throw err;
    }
    return { cheersCount: await prisma.postCheer.count({ where: { postId } }), cheeredByMe: true };
  }

  /**
   * DELETE /:postId/cheer — idempotente: borrar algo que no existe deja count 0 y responde igual.
   * SCRUM-195: si se borró un "¡Vamos!", la notificación agrupada del autor se recalcula en la misma transacción.
   */
  async uncheer(userId: string, postId: string): Promise<CheerState> {
    const post = await this.visiblePost(userId, postId);
    await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const { count } = await tx.postCheer.deleteMany({ where: { postId, userId } });
      if (count > 0 && post.authorId !== userId) {
        await retractCheer(tx, { userId: post.authorId, postId });
      }
    }, TX_OPTIONS);
    return { cheersCount: await prisma.postCheer.count({ where: { postId } }), cheeredByMe: false };
  }

  async listComments(userId: string, postId: string, query: PageQuery): Promise<CommentsPage> {
    const post = await this.visiblePost(userId, postId);
    const where: Prisma.PostCommentWhereInput = query.cursor
      ? { AND: [{ postId }, afterCommentCursorWhere(query.cursor)] }
      : { postId };
    const rows = await prisma.postComment.findMany({
      where,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: query.limit + 1,
      select: commentViewSelect,
    });
    const page = rows.slice(0, query.limit);
    const last = page[page.length - 1];
    const nextCursor = rows.length > query.limit && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null;
    return { items: page.map((row) => toCommentView(row, post.authorId, userId)), nextCursor };
  }

  async createComment(userId: string, postId: string, input: CreateCommentInput): Promise<CommentView> {
    assertNotOffensive(input.body);
    const post = await this.visiblePost(userId, postId);
    try {
      // SCRUM-195: el comentario y el aviso al autor de la publicación van en UNA transacción.
      const row = await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        const created = await tx.postComment.create({
          data: { postId, authorId: userId, body: input.body },
          select: commentViewSelect,
        });
        await notify(tx, {
          userId: post.authorId,
          type: 'POST_COMMENT',
          actorId: userId,
          postId,
          commentId: created.id,
        });
        return created;
      }, TX_OPTIONS);
      return toCommentView(row, post.authorId, userId);
    } catch (err) {
      if (isForeignKeyViolation(err)) {
        throw new ApiError(404, POST_NOT_FOUND_MESSAGE);
      }
      throw err;
    }
  }

  /** Borra el autor del comentario o el autor de la publicación; comentario de otro post → 404. */
  async removeComment(userId: string, postId: string, commentId: string): Promise<void> {
    const post = await this.visiblePost(userId, postId);
    const comment = await prisma.postComment.findFirst({ where: { id: commentId, postId }, select: { authorId: true } });
    if (!comment) {
      throw new ApiError(404, COMMENT_NOT_FOUND_MESSAGE);
    }
    if (!canDeleteComment(comment, post.authorId, userId)) {
      throw new ApiError(403, CANNOT_DELETE_COMMENT_MESSAGE);
    }
    const { count } = await prisma.postComment.deleteMany({ where: { id: commentId, postId } });
    if (count === 0) {
      throw new ApiError(404, COMMENT_NOT_FOUND_MESSAGE);
    }
  }

  /** Comuna que el autor tiene, o equipo NO archivado del que es miembro; si no, 403 NOT_IN_AUDIENCE. */
  private async assertCanPublishIn(userId: string, audience: CreatePostInput['audience']): Promise<void> {
    const allowed =
      audience.type === 'comuna'
        ? await prisma.userComuna.count({ where: { userId, comunaId: audience.id } })
        : await prisma.teamMember.count({ where: { userId, teamId: audience.id, team: { archived: false } } });
    if (allowed === 0) {
      throw new ApiError(403, NOT_IN_AUDIENCE_MESSAGE, [
        { field: 'audience', code: NOT_IN_AUDIENCE_CODE, message: NOT_IN_AUDIENCE_MESSAGE },
      ]);
    }
  }

  /**
   * Pre-chequeo del partido adjunto (sin lock):
   * - 404 si no existe o no juega ningún equipo del que soy miembro (regla de
   *   SCRUM-170; no se distingue cuál: no revela existencia);
   * - cerrado como "no se jugó" → 422 MATCH_NOT_PLAYED;
   * - cerrado como jugado → `result` con los equipos que capitaneo (con lado
   *   'proponente' / 'rival'); si no capitaneo ninguno → 403 NOT_MATCH_CAPTAIN;
   * - sin cerrar: confirmado con DOS reportes (si coincidieran estaría cerrado)
   *   = en disputa → 422 MATCH_NOT_PLAYED; cualquier otro → `upcoming`.
   */
  private async attachmentOf(userId: string, matchId: string): Promise<MatchAttachment> {
    const match = await prisma.match.findUnique({
      where: { id: matchId },
      select: { status: true, closureStatus: true, teams: { select: { teamId: true, side: true } } },
    });
    const teamIds = match ? match.teams.map((t) => t.teamId) : [];
    const memberships =
      teamIds.length > 0
        ? await prisma.teamMember.findMany({
            where: { userId, teamId: { in: teamIds } },
            select: { teamId: true, role: true },
          })
        : [];
    if (!match || memberships.length === 0) {
      throw matchNotFoundError();
    }
    if (match.closureStatus === 'jugado') {
      const sided = new Set(
        match.teams.filter((t) => t.side === 'proponente' || t.side === 'rival').map((t) => t.teamId),
      );
      const captainTeamIds = memberships
        .filter((m) => m.role === 'capitan' && sided.has(m.teamId))
        .map((m) => m.teamId)
        .sort();
      if (captainTeamIds.length === 0) {
        throw notMatchCaptainError();
      }
      return { kind: 'result', captainTeamIds };
    }
    if (match.closureStatus !== null) {
      throw matchNotPlayedError();
    }
    if (match.status === 'confirmado' && (await prisma.matchResultReport.count({ where: { matchId } })) >= 2) {
      throw matchNotPlayedError();
    }
    return { kind: 'upcoming' };
  }
}

/** Cómo se adjunta un partido: regla de siempre (`upcoming`) o publicación de resultado. */
type MatchAttachment = { kind: 'upcoming' } | { kind: 'result'; captainTeamIds: string[] };

function matchNotFoundError(): ApiError {
  return new ApiError(404, MATCH_NOT_FOUND_MESSAGE, [{ field: 'matchId', message: MATCH_NOT_FOUND_MESSAGE }]);
}

function notMatchCaptainError(): ApiError {
  return new ApiError(403, NOT_MATCH_CAPTAIN_MESSAGE, [
    { field: 'matchId', code: NOT_MATCH_CAPTAIN_CODE, message: NOT_MATCH_CAPTAIN_MESSAGE },
  ]);
}

function matchNotPlayedError(): ApiError {
  return new ApiError(422, MATCH_NOT_PLAYED_MESSAGE, [
    { field: 'matchId', code: MATCH_NOT_PLAYED_CODE, message: MATCH_NOT_PLAYED_MESSAGE },
  ]);
}
