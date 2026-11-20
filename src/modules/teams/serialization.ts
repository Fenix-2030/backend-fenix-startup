import { ApiError } from '../../utils/httpError';
import type { ComunaView } from '../comunas/serialization';

/**
 * Serialización REAL de equipos y membresías — shapes EXACTOS del
 * wire-contract congelado en SCRUM-15:
 *   TeamSummary: { id, name, sport, logoUrl, memberCount, myRole, createdAt }
 *   TeamDetail:  { id, name, sport, logoUrl, archived, createdAt, updatedAt, members: MemberView[] }
 *   MemberView:  { userId, role, joinedAt, user: { id, name, email? } }
 * SCRUM-96 (decisión del founder 2026-11-04): `user.email` sale SOLO cuando el
 * viewer es el capitán del equipo; para un jugador la clave no existe (ni
 * `null` ni `''`), tampoco para su propio email (está en GET /api/users/me).
 * SCRUM-45: TeamSummary y TeamDetail suman `comunas: ComunaView[]` (ordenadas
 * por nombre; [] si el equipo no tiene).
 * SCRUM-220: TeamSummary y TeamDetail suman `format: 'f5' | 'f7' | 'f11' | null`
 * (null en equipos sin formato y en todo equipo que no es de fútbol).
 * El campo de BD `User.nombre` se serializa como `name` (contrato wire).
 */
export interface TeamSummaryView {
  id: string;
  name: string;
  sport: string;
  format: string | null;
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
  user: { id: string; name: string; email?: string };
}

export interface TeamDetailView {
  id: string;
  name: string;
  sport: string;
  format: string | null;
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
  format: string | null;
  logoUrl: string | null;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface MemberUserRow {
  id: string;
  /** Solo se lee de la base cuando el viewer es capitán (SCRUM-96). */
  email?: string;
  nombre: string;
}

/** SCRUM-96: `includeEmail` = el viewer es el capitán del equipo. Sin default (allowlist explícita). */
export interface MemberViewOptions {
  includeEmail: boolean;
}

export interface TeamMemberRow {
  userId: string;
  role: string;
  joinedAt: Date;
  user?: MemberUserRow | null;
  team?: TeamRow | null;
}

export function toMemberView(member: TeamMemberRow, options: MemberViewOptions): MemberView {
  if (!member.user) {
    // Con onDelete: Cascade un miembro siempre tiene usuario; esto es solo
    // defensivo ante inconsistencia de datos (nunca ante request válido).
    throw new ApiError(500, 'Inconsistencia de datos: miembro sin usuario');
  }
  if (options.includeEmail && member.user.email === undefined) {
    // El service pidió email para un capitán y no lo leyó: error de programación.
    throw new ApiError(500, 'Inconsistencia de datos: miembro sin email');
  }
  // Allowlist campo a campo: el email solo se agrega para el capitán.
  const user: MemberView['user'] = { id: member.user.id, name: member.user.nombre };
  if (options.includeEmail) {
    user.email = member.user.email;
  }
  return {
    userId: member.userId,
    role: member.role,
    joinedAt: member.joinedAt.toISOString(),
    user,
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
    format: team.format,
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
  options: MemberViewOptions,
): TeamDetailView {
  return {
    id: team.id,
    name: team.name,
    sport: team.sport,
    format: team.format,
    logoUrl: team.logoUrl,
    archived: team.archived,
    createdAt: team.createdAt.toISOString(),
    updatedAt: team.updatedAt.toISOString(),
    members: members.map((member) => toMemberView(member, options)),
    comunas,
  };
}

/**
 * SCRUM-46: rival sugerido. SOLO datos públicos del equipo: nunca miembros,
 * emails, capitán ni memberCount.
 */
export interface RivalView {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  comunas: ComunaView[];
  sharedComunas: number;
}

export interface RivalsPageView {
  teams: RivalView[];
  total: number;
  limit: number;
  offset: number;
  teamHasComunas: boolean;
}

export interface RivalSourceRow {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  sharedComunas: number;
}

/** Construye el RivalView campo a campo (allowlist: nada de la fila se filtra por accidente). */
export function toRivalView(row: RivalSourceRow, comunas: ComunaView[]): RivalView {
  return {
    id: row.id,
    name: row.name,
    sport: row.sport,
    logoUrl: row.logoUrl,
    comunas,
    sharedComunas: row.sharedComunas,
  };
}
