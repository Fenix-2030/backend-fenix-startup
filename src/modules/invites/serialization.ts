/**
 * Shapes EXACTOS del contrato congelado de la épica SCRUM-192 §1 (SCRUM-193).
 * Allowlist campo a campo: la vista pública NO lleva correos, ids de usuario
 * ni datos de jugadores (solo el nombre del capitán y el tamaño del plantel).
 * Fechas en ISO 8601 UTC. `User.nombre` se serializa como `name`.
 */
export interface InviteLinkView {
  token: string;
  url: string;
  expiresAt: string;
  slotsLeft: number | null;
  createdAt: string;
}

export interface InviteJoinedView {
  userId: string;
  name: string;
  joinedAt: string;
}

export interface CaptainInviteView {
  link: InviteLinkView | null;
  joined: InviteJoinedView[];
}

export interface PublicInviteView {
  team: {
    id: string;
    name: string;
    sport: string;
    /** Nombre de la comuna del equipo (la primera por orden alfabético si tiene varias); null si no tiene. */
    comuna: string | null;
    memberCount: number;
    maxMembers: number | null;
  };
  invitedBy: { name: string };
  nextMatch: { rivalName: string; startAt: string; venueName: string } | null;
  expiresAt: string;
  slotsLeft: number | null;
}

export interface AcceptInviteView {
  teamId: string;
  alreadyMember: boolean;
}

export interface InviteLinkRow {
  token: string;
  expiresAt: Date;
  createdAt: Date;
}

/** Ruta de la app (contrato): `/i/:token`. El token es base64url: no necesita escape. */
export function inviteUrl(appBaseUrl: string, token: string): string {
  return `${appBaseUrl.replace(/\/+$/, '')}/i/${token}`;
}

export function toInviteLinkView(row: InviteLinkRow, appBaseUrl: string, slots: number | null): InviteLinkView {
  return {
    token: row.token,
    url: inviteUrl(appBaseUrl, row.token),
    expiresAt: row.expiresAt.toISOString(),
    slotsLeft: slots,
    createdAt: row.createdAt.toISOString(),
  };
}

export interface JoinedRow {
  userId: string;
  joinedAt: Date;
  user: { nombre: string };
}

export function toJoinedView(row: JoinedRow): InviteJoinedView {
  return { userId: row.userId, name: row.user.nombre, joinedAt: row.joinedAt.toISOString() };
}

export interface NextMatchRow {
  startAt: Date;
  venue: { name: string };
  teams: { teamId: string; team: { name: string } }[];
}

/** Próximo partido visto desde `teamId`; null si no hay o si no tiene rival identificable. */
export function toNextMatchView(row: NextMatchRow | null, teamId: string): PublicInviteView['nextMatch'] {
  const rival = row?.teams.find((entry) => entry.teamId !== teamId);
  if (!row || !rival) {
    return null;
  }
  return { rivalName: rival.team.name, startAt: row.startAt.toISOString(), venueName: row.venue.name };
}
