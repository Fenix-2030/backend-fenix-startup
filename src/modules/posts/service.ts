import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import { containsOffensiveContent } from './profanity';
import { postViewSelect, toPostView, canDeletePost, type PostView } from './serialization';
import { encodeCursor, type CreatePostInput, type FeedCursor, type FeedQuery } from './validation';

/** Texto EXACTO del contrato (el frontend lo muestra tal cual). */
export const OFFENSIVE_CONTENT_MESSAGE =
  'Eso no se publica. Se comenta como en la cancha: con respeto y sin funar a nadie.';
export const OFFENSIVE_CONTENT_CODE = 'OFFENSIVE_CONTENT';
export const NOT_IN_AUDIENCE_CODE = 'NOT_IN_AUDIENCE';
export const NOT_IN_AUDIENCE_MESSAGE = 'Solo puedes publicar en tus comunas o en equipos activos que integras';
export const POST_NOT_FOUND_MESSAGE = 'Publicación no encontrada';
export const MATCH_NOT_FOUND_MESSAGE = 'Partido no encontrado';
export const CANNOT_DELETE_POST_MESSAGE = 'Solo el autor o el capitán del equipo pueden borrar esta publicación';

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

  async create(userId: string, input: CreatePostInput): Promise<PostView> {
    assertNotOffensive(input.body);
    await this.assertCanPublishIn(userId, input.audience);
    if (input.matchId !== null) {
      await this.assertMatchOfMyTeams(userId, input.matchId);
    }
    const created = await prisma.post.create({
      data: {
        authorId: userId,
        body: input.body,
        audienceType: input.audience.type,
        comunaId: input.audience.type === 'comuna' ? input.audience.id : null,
        teamId: input.audience.type === 'team' ? input.audience.id : null,
        matchId: input.matchId,
      },
      select: postViewSelect(userId),
    });
    return toPostView(created, userId);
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

  /** El partido existe y juega al menos un equipo del autor; si no, 404 (no se distingue cuál). */
  private async assertMatchOfMyTeams(userId: string, matchId: string): Promise<void> {
    const count = await prisma.match.count({
      where: { id: matchId, teams: { some: { team: { members: { some: { userId } } } } } },
    });
    if (count === 0) {
      throw new ApiError(404, MATCH_NOT_FOUND_MESSAGE, [{ field: 'matchId', message: MATCH_NOT_FOUND_MESSAGE }]);
    }
  }
}
