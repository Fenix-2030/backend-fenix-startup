/**
 * Mock del singleton de PrismaClient (src/config/prisma) para tests sin
 * Postgres real. Emula el comportamiento relevante del cliente: unicidad de
 * email (P2002), findUnique por email/id y store en memoria.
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

const usersByEmail = new Map<string, StoredUser>();
const usersById = new Map<string, StoredUser>();
let idCounter = 0;
let createError: Error | null = null;

const FIXED_CREATED_AT = new Date('2026-10-20T12:00:00.000Z');

/** Fuerza que el próximo user.create lance este error (para simular fallas no-P2002). */
export function __setCreateError(error: Error | null): void {
  createError = error;
}

function uniqueConstraintError(): Error {
  const error = new Error(
    'Unique constraint failed on the fields: (`email`)',
  ) as Error & { code?: string };
  error.code = 'P2002';
  return error;
}

export const prisma = {
  user: {
    async create(args: {
      data: { email: string; passwordHash: string; nombre: string };
    }): Promise<StoredUser> {
      if (createError) {
        throw createError;
      }
      const { email, passwordHash, nombre } = args.data;
      if (usersByEmail.has(email)) {
        throw uniqueConstraintError();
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
  async $disconnect(): Promise<void> {},
};

export function __resetMockPrisma(): void {
  usersByEmail.clear();
  usersById.clear();
  idCounter = 0;
  createError = null;
}

export function __storedUsers(): StoredUser[] {
  return [...usersById.values()];
}

export function __storedUserByEmail(email: string): StoredUser | undefined {
  return usersByEmail.get(email);
}
