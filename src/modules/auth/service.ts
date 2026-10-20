import bcrypt from 'bcrypt';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from './jwt';

const BCRYPT_COST = 12;

/** Serialización REAL del User para las respuestas: passwordHash NUNCA sale. */
export interface UserView {
  id: string;
  email: string;
  nombre: string;
  createdAt: string;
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

export function serializeUser(user: UserRecord): UserView {
  return {
    id: user.id,
    email: user.email,
    nombre: user.nombre,
    createdAt: user.createdAt.toISOString(),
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

  async register(input: {
    email: string;
    password: string;
    nombre: string;
  }): Promise<AuthResult> {
    const passwordHash = await bcrypt.hash(input.password, BCRYPT_COST);
    let user: UserRecord;
    try {
      user = await prisma.user.create({
        data: { email: input.email, passwordHash, nombre: input.nombre },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        throw new ApiError(409, 'El email ya está registrado');
      }
      throw err;
    }
    return { user: serializeUser(user), ...this.issueTokens(user) };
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
    return { user: serializeUser(user), ...this.issueTokens(user) };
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
