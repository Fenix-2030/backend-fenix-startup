import { ApiError } from '../../utils/httpError';
import type { ComunaView } from '../comunas/serialization';

/**
 * Serialización REAL de equipos y membresías — shapes EXACTOS del
 * wire-contract congelado en SCRUM-15:
 *   TeamSummary: { id, name, sport, logoUrl, memberCount, myRole, createdAt }
 *   TeamDetail:  { id, name, sport, logoUrl, archived, createdAt, updatedAt, members: MemberView[] }
 *   MemberView:  { userId, role, joinedAt, user: { id, email, name } }
 * SCRUM-45: TeamSummary y TeamDetail suman `comunas: ComunaView[]` (ordenadas
 * por nombre; [] si el equipo no tiene).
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
  comunas: ComunaView[];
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
  comunas: ComunaView[];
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
  comunas: ComunaView[],
): TeamSummaryView {
  return {
    id: team.id,
    name: team.name,
    sport: team.sport,
    logoUrl: team.logoUrl,
    memberCount,
    myRole,
    createdAt: team.createdAt.toISOString(),
    comunas,
  };
}

export function toTeamDetail(
  team: TeamRow,
  members: TeamMemberRow[],
  comunas: ComunaView[],
): TeamDetailView {
  return {
    id: team.id,
    name: team.name,
    sport: team.sport,
    logoUrl: team.logoUrl,
    archived: team.archived,
    createdAt: team.createdAt.toISOString(),
    updatedAt: team.updatedAt.toISOString(),
    members: members.map(toMemberView),
    comunas,
  };
}
