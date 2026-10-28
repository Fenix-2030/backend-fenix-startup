import { prisma } from '../../config/prisma';
import { TX_OPTIONS } from '../../config/transactions';
import { INVALID_SESSION_MESSAGE } from '../../middleware/requireAuth';
import { lockUserForUpdate, setLockTimeout } from '../../utils/dbLocks';
import { ApiError } from '../../utils/httpError';
import { serializeUser, type UserView } from '../auth/service';
import { replaceUserComunas, resolveComunas, userComunas } from '../comunas/service';

export const USER_COMUNAS_INVALID_MESSAGE = 'Datos de comunas inválidos';

/**
 * Perfil del usuario autenticado y sus comunas (SCRUM-45).
 * Un access token válido de un usuario que ya no existe responde el MISMO 401
 * que una sesión inválida (como /auth/refresh).
 */
export class UsersService {
  async getMe(userId: string): Promise<{ user: UserView }> {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new ApiError(401, INVALID_SESSION_MESSAGE);
    }
    const comunas = await userComunas(prisma, userId);
    return { user: serializeUser(user, comunas) };
  }

  /**
   * REEMPLAZA (no suma) las comunas del usuario en UNA interactive
   * transaction: lock FOR UPDATE de la fila del usuario (serializa PUTs
   * concurrentes), resolución contra el catálogo (400 sin escribir nada) y
   * delete + insert de user_comunas.
   */
  async replaceComunas(userId: string, comunaIds: string[]): Promise<{ user: UserView }> {
    await prisma.$transaction(async (tx) => {
      await setLockTimeout(tx);
      const locked = await lockUserForUpdate(tx, userId);
      if (!locked) {
        throw new ApiError(401, INVALID_SESSION_MESSAGE);
      }
      const comunas = await resolveComunas(tx, comunaIds, USER_COMUNAS_INVALID_MESSAGE);
      await replaceUserComunas(
        tx,
        userId,
        comunas.map((comuna) => comuna.id),
      );
    }, TX_OPTIONS);
    return this.getMe(userId);
  }
}
