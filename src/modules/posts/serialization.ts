import { Prisma } from '@prisma/client';

/**
 * SCRUM-170 · Serialización del Muro — shape EXACTO de `PostView` del contrato
 * congelado (épica SCRUM-169, v1 2026-11-12). Allowlist explícita: nunca sale
 * `email` ni ningún campo que el contrato no liste. `User.nombre` sale como
 * `author.nombre`; `Comuna.nombre` sale como `comuna.name` (contrato).
 */
export interface NamedRef {
  id: string;
  name: string;
}

/** SCRUM-199: equipo de un lado del partido (contrato §4: `{ teamId, name }`). */
export interface PostMatchSideView {
  teamId: string;
  name: string;
}

/**
 * Partido adjunto a una publicación.
 * SCRUM-199 (contrato §4 de SCRUM-192): `id, home, away, result, playedAt,
 * venueName`, LEÍDOS del partido en la misma consulta del feed (nada se copia
 * como texto en la publicación). home = equipo side 'proponente', away = side
 * 'rival' (mismo mapeo que el cierre de SCRUM-197). `result` = marcador
 * confirmado; `playedAt` = inicio del partido (ISO 8601 UTC).
 * Desde SCRUM-199 solo se adjuntan partidos cerrados como jugado, así que en
 * toda publicación NUEVA `result` y `home`/`away` vienen llenos. Pueden venir
 * `null` SOLO en publicaciones anteriores (SCRUM-170 permitía adjuntar partidos
 * próximos): `result` si ese partido no se cerró como jugado, `home`/`away` si
 * es un partido legado sin lados.
 * COMPATIBILIDAD (deprecado): `status, startAt, endAt, venue, teams` son el
 * shape de SCRUM-170 que lee el frontend desplegado (tarjeta versus); se
 * mantienen hasta que el frontend de SCRUM-199 esté en producción.
 */
export interface PostMatchView {
  id: string;
  home: PostMatchSideView | null;
  away: PostMatchSideView | null;
  result: { home: number; away: number } | null;
  playedAt: string;
  venueName: string;
  /** @deprecated SCRUM-170; usar los campos de SCRUM-199. */
  status: string;
  /** @deprecated SCRUM-170; usar `playedAt`. */
  startAt: string;
  /** @deprecated SCRUM-170. */
  endAt: string;
  /** @deprecated SCRUM-170; usar `venueName`. */
  venue: NamedRef;
  /** @deprecated SCRUM-170; usar `home` / `away`. */
  teams: { proponente: NamedRef | null; rival: NamedRef | null };
}

export type PostAudienceView =
  | { type: 'comuna'; comuna: NamedRef }
  | { type: 'team'; team: NamedRef };

export interface PostView {
  id: string;
  body: string;
  createdAt: string;
  author: { id: string; nombre: string };
  audience: PostAudienceView;
  match: PostMatchView | null;
  cheersCount: number;
  cheeredByMe: boolean;
  commentsCount: number;
  canDelete: boolean;
}

/**
 * `select` único de PostView para el viewer: contadores con `_count` y
 * `cheeredByMe`/capitanía con relaciones filtradas por el viewer en la MISMA
 * consulta (sin N+1, §4.3.3).
 */
export function postViewSelect(viewerId: string) {
  return {
    id: true,
    body: true,
    createdAt: true,
    authorId: true,
    audienceType: true,
    author: { select: { id: true, nombre: true } },
    comuna: { select: { id: true, nombre: true } },
    team: {
      select: {
        id: true,
        name: true,
        members: { where: { userId: viewerId, role: 'capitan' }, select: { userId: true } },
      },
    },
    match: {
      select: {
        id: true,
        status: true,
        startAt: true,
        endAt: true,
        closureStatus: true,
        resultHome: true,
        resultAway: true,
        venue: { select: { id: true, name: true } },
        teams: { select: { side: true, team: { select: { id: true, name: true } } } },
      },
    },
    cheers: { where: { userId: viewerId }, select: { userId: true }, take: 1 },
    _count: { select: { cheers: true, comments: true } },
  } satisfies Prisma.PostSelect;
}

export type PostRow = Prisma.PostGetPayload<{ select: ReturnType<typeof postViewSelect> }>;

function toMatchView(match: NonNullable<PostRow['match']>): PostMatchView {
  const side = (wanted: string): NamedRef | null => {
    const link = match.teams.find((t) => t.side === wanted);
    return link ? { id: link.team.id, name: link.team.name } : null;
  };
  const proponente = side('proponente');
  const rival = side('rival');
  const played =
    match.closureStatus === 'jugado' && typeof match.resultHome === 'number' && typeof match.resultAway === 'number';
  return {
    id: match.id,
    home: proponente ? { teamId: proponente.id, name: proponente.name } : null,
    away: rival ? { teamId: rival.id, name: rival.name } : null,
    result: played ? { home: match.resultHome as number, away: match.resultAway as number } : null,
    playedAt: match.startAt.toISOString(),
    venueName: match.venue.name,
    status: match.status,
    startAt: match.startAt.toISOString(),
    endAt: match.endAt.toISOString(),
    venue: { id: match.venue.id, name: match.venue.name },
    teams: { proponente, rival },
  };
}

function toAudienceView(row: PostRow): PostAudienceView {
  if (row.audienceType === 'team' && row.team) {
    return { type: 'team', team: { id: row.team.id, name: row.team.name } };
  }
  if (row.audienceType === 'comuna' && row.comuna) {
    return { type: 'comuna', comuna: { id: row.comuna.id, name: row.comuna.nombre } };
  }
  // El CHECK posts_audience_check y las FKs lo impiden; defensivo ante datos corruptos.
  throw new Error(`post ${row.id}: audiencia inconsistente`);
}

/** El autor, o el capitán del equipo si la audiencia es un equipo. */
export interface DeletableRow {
  authorId: string;
  audienceType: string;
  /** `members` viene filtrado por (viewer, capitan): no vacío = el viewer es capitán. */
  team: { members: { userId: string }[] } | null;
}

export function canDeletePost(row: DeletableRow, viewerId: string): boolean {
  if (row.authorId === viewerId) {
    return true;
  }
  return row.audienceType === 'team' && (row.team?.members.length ?? 0) > 0;
}

export function toPostView(row: PostRow, viewerId: string): PostView {
  return {
    id: row.id,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    author: { id: row.author.id, nombre: row.author.nombre },
    audience: toAudienceView(row),
    match: row.match ? toMatchView(row.match) : null,
    cheersCount: row._count.cheers,
    cheeredByMe: row.cheers.length > 0,
    commentsCount: row._count.comments,
    canDelete: canDeletePost(row, viewerId),
  };
}

/**
 * SCRUM-171 · `CommentView` del contrato: { id, body, createdAt, author: { id, nombre }, canDelete }.
 * canDelete = autor del comentario o autor de la publicación. Nunca `email`.
 */
export interface CommentView {
  id: string;
  body: string;
  createdAt: string;
  author: { id: string; nombre: string };
  canDelete: boolean;
}

export const commentViewSelect = {
  id: true,
  body: true,
  createdAt: true,
  authorId: true,
  author: { select: { id: true, nombre: true } },
} satisfies Prisma.PostCommentSelect;

export type CommentRow = Prisma.PostCommentGetPayload<{ select: typeof commentViewSelect }>;

export function canDeleteComment(comment: { authorId: string }, postAuthorId: string, viewerId: string): boolean {
  return comment.authorId === viewerId || postAuthorId === viewerId;
}

export function toCommentView(row: CommentRow, postAuthorId: string, viewerId: string): CommentView {
  return {
    id: row.id,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    author: { id: row.author.id, nombre: row.author.nombre },
    canDelete: canDeleteComment(row, postAuthorId, viewerId),
  };
}
