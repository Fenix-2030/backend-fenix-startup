/**
 * Mock del singleton de PrismaClient (src/config/prisma) para tests sin
 * Postgres real. Emula el comportamiento relevante del cliente: unicidad
 * (P2002) para email de usuario, (teamId,userId) y (matchId,teamId),
 * findUnique/findMany/update/updateMany/delete/count en memoria y
 * $transaction interactivo.
 *
 * La integración real contra Postgres localhost (`TEST_DATABASE_URL`,
 * schema fenix_test) queda documentada como pendiente en el PR.
 */
export interface StoredUser {
  id: string;
  email: string;
  passwordHash: string;
  nombre: string;
  createdAt: Date;
}

export interface StoredTeam {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredTeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: string;
  joinedAt: Date;
}

export interface StoredVenue {
  id: string;
  name: string;
  sports: string[];
  address: string;
  city: string;
  lat: number | null;
  lng: number | null;
  photos: string[];
  archived: boolean;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredMatch {
  id: string;
  sport: string;
  venueId: string;
  startAt: Date;
  endAt: Date;
  status: string;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredMatchTeam {
  matchId: string;
  teamId: string;
}

const usersByEmail = new Map<string, StoredUser>();
const usersById = new Map<string, StoredUser>();
const teamsById = new Map<string, StoredTeam>();
const teamMembersById = new Map<string, StoredTeamMember>();
const venuesById = new Map<string, StoredVenue>();
const matchesById = new Map<string, StoredMatch>();
const matchTeamsById = new Map<string, StoredMatchTeam>();
let idCounter = 0;
let teamCounter = 0;
let memberCounter = 0;
let venueCounter = 0;
let matchCounter = 0;
let createError: Error | null = null;

const FIXED_CREATED_AT = new Date('2026-10-20T12:00:00.000Z');
const FIXED_UPDATED_AT = new Date('2026-10-20T13:00:00.000Z');
const FIXED_JOINED_AT = new Date('2026-10-20T12:00:00.000Z');

/** Fuerza que el próximo user.create lance este error (para simular fallas no-P2002). */
export function __setCreateError(error: Error | null): void {
  createError = error;
}

function uniqueConstraintError(fields: string): Error {
  const error = new Error(`Unique constraint failed on the fields: (\`${fields}\`)`) as Error & {
    code?: string;
  };
  error.code = 'P2002';
  return error;
}

function recordNotFoundError(): Error {
  const error = new Error('An operation failed because it depends on one or more records that were required but not found.') as Error & {
    code?: string;
  };
  error.code = 'P2025';
  return error;
}

/** Filtro de updateMany/deleteMany de TeamMember (teamId + userId/role opcionales). */
function memberMatches(
  member: StoredTeamMember,
  where: { teamId: string; userId?: string; role?: string },
): boolean {
  return (
    member.teamId === where.teamId &&
    (where.userId === undefined || member.userId === where.userId) &&
    (where.role === undefined || member.role === where.role)
  );
}

interface MockClient {
  user: {
    create(args: { data: { email: string; passwordHash: string; nombre: string } }): Promise<StoredUser>;
    findUnique(args: { where: { email?: string; id?: string } }): Promise<StoredUser | null>;
  };
  team: {
    create(args: {
      data: { name: string; sport: string; logoUrl?: string | null };
    }): Promise<StoredTeam>;
    findUnique(args: { where: { id: string } }): Promise<StoredTeam | null>;
    update(args: { where: { id: string }; data: Partial<StoredTeam> }): Promise<StoredTeam>;
  };
  teamMember: {
    create(args: {
      data: { teamId: string; userId: string; role?: string };
    }): Promise<StoredTeamMember>;
    findUnique(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember | null>;
    findMany(args: {
      where?: { teamId?: string; userId?: string };
      include?: { team?: boolean | object; user?: boolean | object };
      orderBy?: object;
    }): Promise<(StoredTeamMember & { team?: StoredTeam; user?: StoredUser })[]>;
    update(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
      data: { role?: string };
    }): Promise<StoredTeamMember>;
    updateMany(args: {
      where: { teamId: string; userId?: string; role?: string };
      data: { role?: string };
    }): Promise<{ count: number }>;
    delete(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember>;
    deleteMany(args: {
      where: { teamId: string; userId?: string; role?: string };
    }): Promise<{ count: number }>;
    count(args: { where: { teamId: string } }): Promise<number>;
  };
  venue: {
    create(args: {
      data: {
        name: string;
        sports: string[];
        address: string;
        city: string;
        lat?: number | null;
        lng?: number | null;
        photos?: string[];
        ownerId: string;
      };
    }): Promise<StoredVenue>;
    findUnique(args: { where: { id: string } }): Promise<StoredVenue | null>;
    findMany(args: {
      where?: Record<string, unknown>;
      orderBy?: object;
      skip?: number;
      take?: number;
    }): Promise<StoredVenue[]>;
    update(args: { where: { id: string }; data: Partial<StoredVenue> }): Promise<StoredVenue>;
    count(args: { where?: Record<string, unknown> }): Promise<number>;
  };
  match: {
    create(args: {
      data: {
        sport: string;
        venueId: string;
        startAt: Date;
        endAt: Date;
        ownerId: string;
        status?: string;
      };
    }): Promise<StoredMatch>;
    findUnique(args: {
      where: { id: string };
      include?: MatchIncludeArgs;
    }): Promise<(StoredMatch & MatchIncludes) | null>;
    findMany(args: { include?: MatchIncludeArgs }): Promise<(StoredMatch & MatchIncludes)[]>;
    update(args: { where: { id: string }; data: Partial<StoredMatch> }): Promise<StoredMatch>;
  };
  matchTeam: {
    create(args: { data: { matchId: string; teamId: string } }): Promise<StoredMatchTeam>;
    deleteMany(args: { where: { matchId: string } }): Promise<{ count: number }>;
  };
  $disconnect(): Promise<void>;
  $transaction<T>(fn: (tx: MockClient) => Promise<T>): Promise<T>;
}

/** Shape de `include` de match que usan los servicios (venue y teams incluidos). */
interface MatchIncludeArgs {
  venue?: boolean | object;
  teams?: boolean | { include?: { team?: boolean | object } };
}

interface MatchIncludes {
  venue?: StoredVenue | null;
  teams?: (StoredMatchTeam & { team?: StoredTeam | null })[];
}

function findMember(teamId: string, userId: string): StoredTeamMember | null {
  for (const member of teamMembersById.values()) {
    if (member.teamId === teamId && member.userId === userId) {
      return member;
    }
  }
  return null;
}

/**
 * Emula el where de `venue.findMany/count`: AND/OR anidados, `archived`,
 * `ownerId`, `city: { contains, mode: 'insensitive' }` (case-insensitive) y
 * `sports: { has }`. Un filtro no reconocido no matchea (fail-closed).
 */
function matchVenueFilters(venue: StoredVenue, filters: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filters)) {
    if (key === 'AND') {
      if (!Array.isArray(cond)) {
        return false;
      }
      for (const sub of cond) {
        if (!matchVenueFilters(venue, sub as Record<string, unknown>)) {
          return false;
        }
      }
      continue;
    }
    if (key === 'OR') {
      if (!Array.isArray(cond)) {
        return false;
      }
      const any = cond.some((sub) => matchVenueFilters(venue, sub as Record<string, unknown>));
      if (!any) {
        return false;
      }
      continue;
    }
    if (key === 'archived') {
      if (venue.archived !== cond) {
        return false;
      }
      continue;
    }
    if (key === 'ownerId') {
      if (venue.ownerId !== cond) {
        return false;
      }
      continue;
    }
    if (key === 'city') {
      const cityCond = cond as { contains?: string };
      if (typeof cityCond?.contains === 'string') {
        const needle = cityCond.contains.toLowerCase();
        if (!venue.city.toLowerCase().includes(needle)) {
          return false;
        }
      }
      continue;
    }
    if (key === 'sports') {
      const sportsCond = cond as { has?: string };
      if (typeof sportsCond?.has === 'string' && !venue.sports.includes(sportsCond.has)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

function filterVenues(where: Record<string, unknown> | undefined): StoredVenue[] {
  if (!where || Object.keys(where).length === 0) {
    return [...venuesById.values()];
  }
  return [...venuesById.values()].filter((venue) => matchVenueFilters(venue, where));
}

function findMatchTeams(matchId: string): StoredMatchTeam[] {
  return [...matchTeamsById.values()].filter((mt) => mt.matchId === matchId);
}

/** Adjunta venue/teams según el include (copias, sin aliasear el store). */
function attachMatchIncludes(
  match: StoredMatch,
  include: MatchIncludeArgs | undefined,
): StoredMatch & MatchIncludes {
  const out: StoredMatch & MatchIncludes = { ...match };
  if (include?.venue) {
    const venue = venuesById.get(match.venueId);
    out.venue = venue ? { ...venue, sports: [...venue.sports], photos: [...venue.photos] } : null;
  }
  if (include?.teams) {
    out.teams = findMatchTeams(match.id).map((mt) => {
      const team = teamsById.get(mt.teamId);
      return { ...mt, team: team ? { ...team } : null };
    });
  }
  return out;
}

const prisma: MockClient = {
  user: {
    async create(args: {
      data: { email: string; passwordHash: string; nombre: string };
    }): Promise<StoredUser> {
      if (createError) {
        throw createError;
      }
      const { email, passwordHash, nombre } = args.data;
      if (usersByEmail.has(email)) {
        throw uniqueConstraintError('email');
      }
      idCounter += 1;
      const user: StoredUser = {
        id: `mock-user-${idCounter}`,
        email,
        passwordHash,
        nombre,
        createdAt: FIXED_CREATED_AT,
      };
      usersByEmail.set(email, user);
      usersById.set(user.id, user);
      return user;
    },
    async findUnique(args: { where: { email?: string; id?: string } }): Promise<StoredUser | null> {
      if (args.where.email !== undefined) {
        return usersByEmail.get(args.where.email) ?? null;
      }
      if (args.where.id !== undefined) {
        return usersById.get(args.where.id) ?? null;
      }
      return null;
    },
  },

  team: {
    async create(args: {
      data: { name: string; sport: string; logoUrl?: string | null };
    }): Promise<StoredTeam> {
      teamCounter += 1;
      const createdAt = new Date(FIXED_CREATED_AT.getTime() + teamCounter * 1000);
      const team: StoredTeam = {
        id: `mock-team-${teamCounter}`,
        name: args.data.name,
        sport: args.data.sport,
        logoUrl: args.data.logoUrl ?? null,
        archived: false,
        createdAt,
        updatedAt: createdAt,
      };
      teamsById.set(team.id, team);
      return { ...team };
    },
    async findUnique(args: { where: { id: string } }): Promise<StoredTeam | null> {
      const team = teamsById.get(args.where.id);
      return team ? { ...team } : null;
    },
    async update(args: { where: { id: string }; data: Partial<StoredTeam> }): Promise<StoredTeam> {
      const team = teamsById.get(args.where.id);
      if (!team) {
        throw recordNotFoundError();
      }
      Object.assign(team, args.data);
      team.updatedAt = FIXED_UPDATED_AT;
      return { ...team };
    },
  },

  teamMember: {
    async create(args: {
      data: { teamId: string; userId: string; role?: string };
    }): Promise<StoredTeamMember> {
      const { teamId, userId } = args.data;
      if (findMember(teamId, userId)) {
        throw uniqueConstraintError('teamId_userId');
      }
      memberCounter += 1;
      const member: StoredTeamMember = {
        id: `mock-member-${memberCounter}`,
        teamId,
        userId,
        role: args.data.role ?? 'jugador',
        joinedAt: FIXED_JOINED_AT,
      };
      teamMembersById.set(member.id, member);
      return { ...member };
    },
    async findUnique(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember | null> {
      const { teamId, userId } = args.where.teamId_userId;
      const member = findMember(teamId, userId);
      return member ? { ...member } : null;
    },
    async findMany(args: {
      where?: { teamId?: string; userId?: string };
      include?: { team?: boolean | object; user?: boolean | object };
      orderBy?: object;
    }): Promise<(StoredTeamMember & { team?: StoredTeam; user?: StoredUser })[]> {
      const where = args.where ?? {};
      let members = [...teamMembersById.values()];
      if (where.teamId !== undefined) {
        members = members.filter((m) => m.teamId === where.teamId);
      }
      if (where.userId !== undefined) {
        members = members.filter((m) => m.userId === where.userId);
      }
      return members.map((member) => {
        const out: StoredTeamMember & { team?: StoredTeam; user?: StoredUser } = {
          ...member,
        };
        if (args.include?.team) {
          const team = teamsById.get(member.teamId);
          if (team) {
            out.team = { ...team };
          }
        }
        if (args.include?.user) {
          const user = usersById.get(member.userId);
          if (user) {
            out.user = { ...user };
          }
        }
        return out;
      });
    },
    async update(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
      data: { role?: string };
    }): Promise<StoredTeamMember> {
      const { teamId, userId } = args.where.teamId_userId;
      const member = findMember(teamId, userId);
      if (!member) {
        throw recordNotFoundError();
      }
      if (args.data.role !== undefined) {
        member.role = args.data.role;
      }
      return { ...member };
    },
    async updateMany(args: {
      where: { teamId: string; userId?: string; role?: string };
      data: { role?: string };
    }): Promise<{ count: number }> {
      let count = 0;
      for (const member of teamMembersById.values()) {
        if (memberMatches(member, args.where)) {
          if (args.data.role !== undefined) {
            member.role = args.data.role;
          }
          count += 1;
        }
      }
      return { count };
    },
    async delete(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember> {
      const { teamId, userId } = args.where.teamId_userId;
      const member = findMember(teamId, userId);
      if (!member) {
        throw recordNotFoundError();
      }
      teamMembersById.delete(member.id);
      return { ...member };
    },
    async deleteMany(args: {
      where: { teamId: string; userId?: string; role?: string };
    }): Promise<{ count: number }> {
      let count = 0;
      for (const member of [...teamMembersById.values()]) {
        if (memberMatches(member, args.where)) {
          teamMembersById.delete(member.id);
          count += 1;
        }
      }
      return { count };
    },
    async count(args: { where: { teamId: string } }): Promise<number> {
      let count = 0;
      for (const member of teamMembersById.values()) {
        if (member.teamId === args.where.teamId) {
          count += 1;
        }
      }
      return count;
    },
  },

  venue: {
    async create(args: {
      data: {
        name: string;
        sports: string[];
        address: string;
        city: string;
        lat?: number | null;
        lng?: number | null;
        photos?: string[];
        ownerId: string;
      };
    }): Promise<StoredVenue> {
      venueCounter += 1;
      const createdAt = new Date(FIXED_CREATED_AT.getTime() + venueCounter * 1000);
      const venue: StoredVenue = {
        id: `mock-venue-${venueCounter}`,
        name: args.data.name,
        sports: args.data.sports,
        address: args.data.address,
        city: args.data.city,
        lat: args.data.lat ?? null,
        lng: args.data.lng ?? null,
        photos: args.data.photos ?? [],
        archived: false,
        ownerId: args.data.ownerId,
        createdAt,
        updatedAt: createdAt,
      };
      venuesById.set(venue.id, venue);
      return { ...venue };
    },
    async findUnique(args: { where: { id: string } }): Promise<StoredVenue | null> {
      const venue = venuesById.get(args.where.id);
      return venue ? { ...venue, sports: [...venue.sports], photos: [...venue.photos] } : null;
    },
    async findMany(args: {
      where?: Record<string, unknown>;
      orderBy?: object;
      skip?: number;
      take?: number;
    }): Promise<StoredVenue[]> {
      let venues = filterVenues(args.where);
      // El servicio solo usa orderBy { createdAt: 'desc' } (contrato congelado).
      venues.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      const skip = args.skip ?? 0;
      const take = args.take;
      if (take !== undefined) {
        venues = venues.slice(skip, skip + take);
      } else {
        venues = venues.slice(skip);
      }
      return venues.map((venue) => ({ ...venue, sports: [...venue.sports], photos: [...venue.photos] }));
    },
    async update(args: { where: { id: string }; data: Partial<StoredVenue> }): Promise<StoredVenue> {
      const venue = venuesById.get(args.where.id);
      if (!venue) {
        throw recordNotFoundError();
      }
      Object.assign(venue, args.data);
      venue.updatedAt = FIXED_UPDATED_AT;
      return { ...venue, sports: [...venue.sports], photos: [...venue.photos] };
    },
    async count(args: { where?: Record<string, unknown> }): Promise<number> {
      return filterVenues(args.where).length;
    },
  },

  match: {
    async create(args: {
      data: {
        sport: string;
        venueId: string;
        startAt: Date;
        endAt: Date;
        ownerId: string;
        status?: string;
      };
    }): Promise<StoredMatch> {
      matchCounter += 1;
      const createdAt = new Date(FIXED_CREATED_AT.getTime() + matchCounter * 1000);
      const match: StoredMatch = {
        id: `mock-match-${matchCounter}`,
        sport: args.data.sport,
        venueId: args.data.venueId,
        startAt: args.data.startAt,
        endAt: args.data.endAt,
        status: args.data.status ?? 'propuesto',
        ownerId: args.data.ownerId,
        createdAt,
        updatedAt: createdAt,
      };
      matchesById.set(match.id, match);
      return { ...match };
    },
    async findUnique(args: {
      where: { id: string };
      include?: MatchIncludeArgs;
    }): Promise<(StoredMatch & MatchIncludes) | null> {
      const match = matchesById.get(args.where.id);
      if (!match) {
        return null;
      }
      return attachMatchIncludes(match, args.include);
    },
    async findMany(args: { include?: MatchIncludeArgs }): Promise<(StoredMatch & MatchIncludes)[]> {
      return [...matchesById.values()].map((match) => attachMatchIncludes(match, args.include));
    },
    async update(args: { where: { id: string }; data: Partial<StoredMatch> }): Promise<StoredMatch> {
      const match = matchesById.get(args.where.id);
      if (!match) {
        throw recordNotFoundError();
      }
      Object.assign(match, args.data);
      match.updatedAt = FIXED_UPDATED_AT;
      return { ...match };
    },
  },

  matchTeam: {
    async create(args: { data: { matchId: string; teamId: string } }): Promise<StoredMatchTeam> {
      const { matchId, teamId } = args.data;
      const key = `${matchId}\u0000${teamId}`;
      if (matchTeamsById.has(key)) {
        // PK compuesta @@id([matchId, teamId]) de match_teams.
        throw uniqueConstraintError('matchId_teamId');
      }
      const link: StoredMatchTeam = { matchId, teamId };
      matchTeamsById.set(key, link);
      return { ...link };
    },
    async deleteMany(args: { where: { matchId: string } }): Promise<{ count: number }> {
      let count = 0;
      for (const [key, link] of matchTeamsById.entries()) {
        if (link.matchId === args.where.matchId) {
          matchTeamsById.delete(key);
          count += 1;
        }
      }
      return { count };
    },
  },

  async $disconnect(): Promise<void> {},

  async $transaction<T>(fn: (tx: MockClient) => Promise<T>): Promise<T> {
    return fn(prisma);
  },
};

export { prisma };

export function __resetMockPrisma(): void {
  usersByEmail.clear();
  usersById.clear();
  teamsById.clear();
  teamMembersById.clear();
  venuesById.clear();
  matchesById.clear();
  matchTeamsById.clear();
  idCounter = 0;
  teamCounter = 0;
  memberCounter = 0;
  venueCounter = 0;
  matchCounter = 0;
  createError = null;
}

export function __storedUsers(): StoredUser[] {
  return [...usersById.values()];
}

export function __storedUserByEmail(email: string): StoredUser | undefined {
  return usersByEmail.get(email);
}

export function __storedTeams(): StoredTeam[] {
  return [...teamsById.values()];
}

export function __storedTeamById(id: string): StoredTeam | undefined {
  return teamsById.get(id);
}

export function __storedTeamMembers(): StoredTeamMember[] {
  return [...teamMembersById.values()];
}

export function __storedVenues(): StoredVenue[] {
  return [...venuesById.values()];
}

export function __storedVenueById(id: string): StoredVenue | undefined {
  const venue = venuesById.get(id);
  return venue ? { ...venue } : undefined;
}

export function __storedMatches(): StoredMatch[] {
  return [...matchesById.values()];
}

export function __storedMatchById(id: string): StoredMatch | undefined {
  const match = matchesById.get(id);
  return match ? { ...match } : undefined;
}

export function __storedMatchTeams(): StoredMatchTeam[] {
  return [...matchTeamsById.values()];
}

/** Siembra un usuario registrado directamente en el store (sin bcrypt). */
export async function __seedUser(input: { email: string; nombre: string }): Promise<StoredUser> {
  return prisma.user.create({
    data: { email: input.email.toLowerCase(), passwordHash: 'mock-password-hash', nombre: input.nombre },
  });
}

/** Siembra un equipo directamente en el store (bypassa la validación de app). */
export function __seedTeam(
  overrides: Partial<StoredTeam> & { name: string; sport: string },
): StoredTeam {
  teamCounter += 1;
  const createdAt = overrides.createdAt ?? new Date(FIXED_CREATED_AT.getTime() + teamCounter * 1000);
  const team: StoredTeam = {
    id: overrides.id ?? `mock-team-${teamCounter}`,
    name: overrides.name,
    sport: overrides.sport,
    logoUrl: overrides.logoUrl ?? null,
    archived: overrides.archived ?? false,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
  teamsById.set(team.id, team);
  return team;
}

/** Siembra una membresía directamente en el store (bypassa la validación de app). */
export function __seedTeamMember(input: {
  teamId: string;
  userId: string;
  role?: string;
  joinedAt?: Date;
}): StoredTeamMember {
  memberCounter += 1;
  const member: StoredTeamMember = {
    id: `mock-member-${memberCounter}`,
    teamId: input.teamId,
    userId: input.userId,
    role: input.role ?? 'jugador',
    joinedAt: input.joinedAt ?? FIXED_JOINED_AT,
  };
  teamMembersById.set(member.id, member);
  return member;
}

/** Siembra una cancha directamente en el store (bypassa la validación de app). */
export function __seedVenue(overrides: {
  id?: string;
  name: string;
  sports?: string[];
  address?: string;
  city?: string;
  lat?: number | null;
  lng?: number | null;
  photos?: string[];
  archived?: boolean;
  ownerId: string;
  createdAt?: Date;
  updatedAt?: Date;
}): StoredVenue {
  venueCounter += 1;
  const createdAt = overrides.createdAt ?? new Date(FIXED_CREATED_AT.getTime() + venueCounter * 1000);
  const venue: StoredVenue = {
    id: overrides.id ?? `mock-venue-${venueCounter}`,
    name: overrides.name,
    sports: overrides.sports ?? ['futbol'],
    address: overrides.address ?? 'Av. Siempre Viva 742',
    city: overrides.city ?? 'Córdoba',
    lat: overrides.lat ?? null,
    lng: overrides.lng ?? null,
    photos: overrides.photos ?? [],
    archived: overrides.archived ?? false,
    ownerId: overrides.ownerId,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
  venuesById.set(venue.id, venue);
  return venue;
}

/** Siembra un partido directamente en el store (bypassa la validación de app). */
export function __seedMatch(overrides: {
  id?: string;
  sport?: string;
  venueId: string;
  startAt?: Date;
  endAt?: Date;
  status?: string;
  ownerId: string;
  createdAt?: Date;
  updatedAt?: Date;
}): StoredMatch {
  matchCounter += 1;
  const createdAt = overrides.createdAt ?? new Date(FIXED_CREATED_AT.getTime() + matchCounter * 1000);
  const match: StoredMatch = {
    id: overrides.id ?? `mock-match-${matchCounter}`,
    sport: overrides.sport ?? 'futbol',
    venueId: overrides.venueId,
    startAt: overrides.startAt ?? new Date('2026-11-01T18:00:00.000Z'),
    endAt: overrides.endAt ?? new Date('2026-11-01T19:00:00.000Z'),
    status: overrides.status ?? 'propuesto',
    ownerId: overrides.ownerId,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
  matchesById.set(match.id, match);
  return match;
}

/** Siembra un enlace match_teams directamente en el store (sin chequeo de PK). */
export function __seedMatchTeam(input: { matchId: string; teamId: string }): StoredMatchTeam {
  const link: StoredMatchTeam = { matchId: input.matchId, teamId: input.teamId };
  matchTeamsById.set(`${link.matchId}\u0000${link.teamId}`, link);
  return link;
}
