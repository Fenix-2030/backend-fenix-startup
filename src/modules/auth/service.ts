import bcrypt from 'bcrypt';
import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import type { ComunaView } from '../comunas/serialization';
import { resolveComunas, userComunas } from '../comunas/service';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from './jwt';

const BCRYPT_COST = 12;

/** Mensaje del 400 de register (también para una comuna inexistente en el catálogo). */
export const REGISTER_INVALID_MESSAGE = 'Datos de registro inválidos';

/**
 * Serialización REAL del User para las respuestas: passwordHash NUNCA sale.
 * SCRUM-45: suma `comunas: ComunaView[]` (ordenadas por nombre; puede ser []).
 */
export interface UserView {
  id: string;
  email: string;
  nombre: string;
  createdAt: string;
  comunas: ComunaView[];
}

interface UserRecord {
  id: string;
  email: string;
  nombre: string;
  createdAt: Date;
}

export interface AuthResult {
  user: UserView;
  accessToken: string;
  refreshToken: string;
}

export function serializeUser(user: UserRecord, comunas: ComunaView[]): UserView {
  return {
    id: user.id,
    email: user.email,
    nombre: user.nombre,
    createdAt: user.createdAt.toISOString(),
    comunas,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002'
  );
}

// Hash de costo real para igualar el tiempo de respuesta cuando el email no
// existe (mitiga la enumeración de usuarios por timing; el mensaje 401 ya es único).
let dummyHashCache: string | null = null;
async function compareAgainstDummy(password: string): Promise<void> {
  if (!dummyHashCache) {
    dummyHashCache = bcrypt.hashSync('fenix-dummy-password-for-timing', BCRYPT_COST);
  }
  await bcrypt.compare(password, dummyHashCache);
}

export interface AuthServiceDeps {
  jwtSecret: string;
}

export class AuthService {
  private readonly jwtSecret: string;

  constructor(deps: AuthServiceDeps) {
    this.jwtSecret = deps.jwtSecret;
  }

  /**
   * Crea el usuario y (SCRUM-45) sus comunas, si vinieron, en UNA interactive
   * transaction: primero se resuelven las comunas contra el catálogo (400 sin
   * escribir nada si alguna no existe), después se crea el usuario y sus
   * filas de user_comunas. El hash bcrypt se calcula ANTES, fuera de la
   * transacción, para no retener una conexión durante ~250 ms.
   */
  async register(input: {
    email: string;
    password: string;
    nombre: string;
    comunaIds?: string[];
  }): Promise<AuthResult> {
    const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);
    let result: { user: UserRecord; comunas: ComunaView[] };
    try {
      result = await prisma.$transaction(async (tx) => {
        await setLockTimeout(tx);
        const comunas = input.comunaIds
          ? await resolveComunas(tx, input.comunaIds, REGISTER_INVALID_MESSAGE)
          : [];
        const user = await tx.user.create({
          data: { email: input.email, passwordHash, nombre: input.nombre },
        });
        if (comunas.length > 0) {
          await tx.userComuna.createMany({
            data: comunas.map((comuna) => ({ userId: user.id, comunaId: comuna.id })),
          });
        }
        return { user, comunas };
      }, TX_OPTIONS);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ApiError(409, 'El email ya está registrado');
      }
      throw err;
    }
    return { user: serializeUser(result.user, result.comunas), ...this.issueTokens(result.user) };
  }

  async login(input: { email: string; password: string }): Promise<AuthResult> {
    const user = await prisma.user.findUnique({ where: { email: input.email } });
    if (!user) {
      await compareAgainstDummy(input.password);
      throw new ApiError(401, 'Credenciales inválidas');
    }
    const passwordMatches = await bcrypt.compare(input.password, user.passwordHash);
    if (!passwordMatches) {
      throw new ApiError(401, 'Credenciales inválidas');
    }
    const comunas = await userComunas(prisma, user.id);
    return { user: serializeUser(user, comunas), ...this.issueTokens(user) };
  }

  /** Stateless: rota el refresh (emite uno nuevo) sin blacklist (tradeoff MVP). */
  async refresh(refreshToken: string): Promise<{
    accessToken: string;
    refreshToken: string;
  }> {
    const payload = verifyRefreshToken(refreshToken, this.jwtSecret);
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user) {
      throw new ApiError(401, 'Sesión inválida o expirada');
    }
    const tokens = this.issueTokens(user);
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  }

  private issueTokens(user: { id: string; email: string }): {
    accessToken: string;
    refreshToken: string;
  } {
    return {
      accessToken: signAccessToken({ userId: user.id, email: user.email }, this.jwtSecret),
      refreshToken: signRefreshToken({ userId: user.id }, this.jwtSecret),
    };
  }
}
