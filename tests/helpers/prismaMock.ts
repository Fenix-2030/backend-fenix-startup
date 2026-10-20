/**
 * Mock del singleton de PrismaClient (src/config/prisma) para tests sin
 * Postgres real. Emula el comportamiento relevante del cliente: unicidad
 * (P2002) para email de usuario y para (teamId,userId), findUnique/findMany/
 * update/updateMany/delete/count en memoria y $transaction interactivo.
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

const usersByEmail = new Map<string, StoredUser>();
const usersById = new Map<string, StoredUser>();
const teamsById = new Map<string, StoredTeam>();
const teamMembersById = new Map<string, StoredTeamMember>();
let idCounter = 0;
let teamCounter = 0;
let memberCounter = 0;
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
      where: { teamId: string; role?: string };
      data: { role?: string };
    }): Promise<{ count: number }>;
    delete(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember>;
    count(args: { where: { teamId: string } }): Promise<number>;
  };
  $disconnect(): Promise<void>;
  $transaction<T>(fn: (tx: MockClient) => Promise<T>): Promise<T>;
}

function findMember(teamId: string, userId: string): StoredTeamMember | null {
  for (const member of teamMembersById.values()) {
    if (member.teamId === teamId && member.userId === userId) {
      return member;
    }
  }
  return null;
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
      where: { teamId: string; role?: string };
      data: { role?: string };
    }): Promise<{ count: number }> {
      let count = 0;
      for (const member of teamMembersById.values()) {
        const teamMatches = member.teamId === args.where.teamId;
        const roleMatches = args.where.role === undefined || member.role === args.where.role;
        if (teamMatches && roleMatches) {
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
  idCounter = 0;
  teamCounter = 0;
  memberCounter = 0;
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
