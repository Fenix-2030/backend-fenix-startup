import { ApiError } from '../../utils/httpError';

/**
 * Serialización REAL de equipos y membresías — shapes EXACTOS del
 * wire-contract congelado en SCRUM-15:
 *   TeamSummary: { id, name, sport, logoUrl, memberCount, myRole, createdAt }
 *   TeamDetail:  { id, name, sport, logoUrl, archived, createdAt, updatedAt, members: MemberView[] }
 *   MemberView:  { userId, role, joinedAt, user: { id, email, name } }
 * El campo de BD `User.nombre` se serializa como `name` (contrato wire).
 */
export interface TeamSummaryView {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  memberCount: number;
  myRole: string;
  createdAt: string;
}

export interface MemberView {
  userId: string;
  role: string;
  joinedAt: string;
  user: { id: string; email: string; name: string };
}

export interface TeamDetailView {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  members: MemberView[];
}

export interface TeamRow {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface MemberUserRow {
  id: string;
  email: string;
  nombre: string;
}

export interface TeamMemberRow {
  userId: string;
  role: string;
  joinedAt: Date;
  user?: MemberUserRow | null;
  team?: TeamRow | null;
}

export function toMemberView(member: TeamMemberRow): MemberView {
  if (!member.user) {
    // Con onDelete: Cascade un miembro siempre tiene usuario; esto es solo
    // defensivo ante inconsistencia de datos (nunca ante request válido).
    throw new ApiError(500, 'Inconsistencia de datos: miembro sin usuario');
  }
  return {
    userId: member.userId,
    role: member.role,
    joinedAt: member.joinedAt.toISOString(),
    user: { id: member.user.id, email: member.user.email, name: member.user.nombre },
  };
}

export function toTeamSummary(
  team: TeamRow,
  memberCount: number,
  myRole: string,
): TeamSummaryView {
  return {
    id: team.id,
    name: team.name,
    sport: team.sport,
    logoUrl: team.logoUrl,
    memberCount,
    myRole,
    createdAt: team.createdAt.toISOString(),
  };
}

export function toTeamDetail(team: TeamRow, members: TeamMemberRow[]): TeamDetailView {
  return {
    id: team.id,
    name: team.name,
    sport: team.sport,
    logoUrl: team.logoUrl,
    archived: team.archived,
    createdAt: team.createdAt.toISOString(),
    updatedAt: team.updatedAt.toISOString(),
    members: members.map(toMemberView),
  };
}
