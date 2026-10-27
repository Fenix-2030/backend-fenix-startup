import bcrypt from 'bcrypt';
import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import type { ComunaView } from '../comunas/serialization';
import { resolveComunas, userComunas } from '../comunas/service';
import type { GoogleIdentity } from './google';
import { signAccessToken, signRefreshToken, verifyRefreshToken } from './jwt';

const BCRYPT_COST = 12;

/** Mensaje del 400 de register (también para una comuna inexistente en el catálogo). */
export const REGISTER_INVALID_MESSAGE = 'Datos de registro inválidos';

/** SCRUM-14: cuenta sin contraseña (se vinculó a Google). */
export const GOOGLE_ONLY_MESSAGE = 'Esta cuenta inicia sesión con Google. Usa "Continuar con Google".';
export const GOOGLE_UNVERIFIED_MESSAGE =
  'Tu cuenta de Google no tiene el correo verificado. Verifícalo en Google o crea una cuenta con email y contraseña.';
export const GOOGLE_CONFLICT_MESSAGE = 'Este correo ya está vinculado a otra cuenta de Google.';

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

/** Resultado del login con Google: `isNewUser` distingue alta de ingreso (analítica). */
export interface GoogleAuthResult extends AuthResult {
  isNewUser: boolean;
}

/** Nombre a mostrar desde Google; mismo rango que el registro (2..100). */
function googleDisplayName(identity: GoogleIdentity, email: string): string {
  const fromGoogle = identity.name?.trim().slice(0, 100) ?? '';
  if (fromGoogle.length >= 2) return fromGoogle;
  const local = email.split('@')[0]?.slice(0, 100) ?? '';
  return local.length >= 2 ? local : 'Jugador';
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
    if (user.passwordHash === null) {
      // Cuenta vinculada a Google (SCRUM-14): no tiene contraseña que comparar.
      await compareAgainstDummy(input.password);
      throw new ApiError(401, GOOGLE_ONLY_MESSAGE);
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
    // SCRUM-14: al vincular Google se cortan las sesiones previas. Se compara en
    // segundos (granularidad de `iat`): lo emitido en el mismo segundo sigue valiendo.
    if (user.sessionsValidAfter) {
      const cutoff = Math.floor(user.sessionsValidAfter.getTime() / 1000);
      if (payload.iat === undefined || payload.iat < cutoff) {
        throw new ApiError(401, 'Sesión inválida o expirada');
      }
    }
    const tokens = this.issueTokens(user);
    return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken };
  }

  /**
   * SCRUM-14 · "Continuar con Google". La identidad ya viene verificada
   * (firma, audiencia, emisor y expiración) por `GoogleVerifier`.
   * 1. Ya vinculada (`googleSub`) → ingresa.
   * 2. Mismo correo con cuenta propia → se VINCULA a esa cuenta y, como la app
   *    no verifica correos al registrarse, se desactiva la contraseña y se
   *    cortan las sesiones previas: quien hubiera registrado ese correo sin ser
   *    su dueño pierde el acceso (anti pre-secuestro de cuentas).
   * 3. Correo nuevo → crea la cuenta sin contraseña ni comunas.
   */
  async loginWithGoogle(identity: GoogleIdentity): Promise<GoogleAuthResult> {
    if (!identity.emailVerified) {
      throw new ApiError(401, GOOGLE_UNVERIFIED_MESSAGE);
    }
    const email = identity.email.trim().toLowerCase();

    const bySub = await prisma.user.findUnique({ where: { googleSub: identity.sub } });
    if (bySub) {
      return this.googleResult(bySub, false);
    }

    const byEmail = await prisma.user.findUnique({ where: { email } });
    if (byEmail) {
      if (byEmail.googleSub !== null && byEmail.googleSub !== identity.sub) {
        throw new ApiError(409, GOOGLE_CONFLICT_MESSAGE);
      }
      const linked = await prisma.user.update({
        where: { id: byEmail.id },
        data: { googleSub: identity.sub, passwordHash: null, sessionsValidAfter: new Date() },
      });
      return this.googleResult(linked, false);
    }

    try {
      const created = await prisma.user.create({
        data: { email, passwordHash: null, nombre: googleDisplayName(identity, email), googleSub: identity.sub },
      });
      return this.googleResult(created, true);
    } catch (err) {
      // Dos clics simultáneos: el segundo encuentra la cuenta que creó el primero.
      if (isUniqueConstraintError(err)) {
        const winner = await prisma.user.findUnique({ where: { googleSub: identity.sub } });
        if (winner) return this.googleResult(winner, false);
        throw new ApiError(409, 'El email ya está registrado');
      }
      throw err;
    }
  }

  private async googleResult(user: UserRecord, isNewUser: boolean): Promise<GoogleAuthResult> {
    const comunas = await userComunas(prisma, user.id);
    return { user: serializeUser(user, comunas), ...this.issueTokens(user), isNewUser };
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
