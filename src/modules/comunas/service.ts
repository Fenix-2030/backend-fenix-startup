import type { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import { comunasFromLinks, sortComunas, toComunaView, type ComunaView } from './serialization';
import { COMUNAS_FIELD, comunaInvalidMessage } from './validation';

/**
 * Acceso al catálogo de comunas y a las comunas de usuarios y equipos
 * (SCRUM-45). Las funciones que reciben `db` funcionan con el cliente global
 * o con el `tx` de una interactive transaction (así las escrituras quedan en
 * la MISMA transacción que el usuario/equipo).
 */
type Db = Prisma.TransactionClient;

/** Catálogo completo ordenado por nombre (collation es). */
export async function listComunas(): Promise<ComunaView[]> {
  const rows = await prisma.comuna.findMany({ select: { id: true, nombre: true } });
  return sortComunas(rows.map(toComunaView));
}

/**
 * Resuelve `ids` (ya validados en forma) contra el catálogo y devuelve sus
 * ComunaView ordenadas. Si alguno no existe → 400 con
 * `errors[{ field, message: 'Comuna inválida: <id>' }]` (el primero, en el
 * orden recibido; `field` = 'comunaIds' salvo que se indique otro, p. ej.
 * 'comunaId' en canchas — SCRUM-47) y `message` = el del endpoint. Se llama
 * ANTES de cualquier escritura de la transacción.
 */
export async function resolveComunas(
  db: Db,
  ids: string[],
  invalidMessage: string,
  field: string = COMUNAS_FIELD,
): Promise<ComunaView[]> {
  const rows = await db.comuna.findMany({ where: { id: { in: ids } }, select: { id: true, nombre: true } });
  const found = new Set(rows.map((row) => row.id));
  const missing = ids.find((id) => !found.has(id));
  if (missing !== undefined) {
    throw new ApiError(400, invalidMessage, [{ field, message: comunaInvalidMessage(missing) }]);
  }
  return sortComunas(rows.map(toComunaView));
}

/** Comunas del usuario, ordenadas (0..5). */
export async function userComunas(db: Db, userId: string): Promise<ComunaView[]> {
  const links = await db.userComuna.findMany({ where: { userId }, include: { comuna: true } });
  return comunasFromLinks(links);
}

/** Comunas de varios equipos en UNA consulta (sin N+1): teamId → ComunaView[] ordenadas. */
export async function teamsComunas(db: Db, teamIds: string[]): Promise<Map<string, ComunaView[]>> {
  const result = new Map<string, ComunaView[]>();
  if (teamIds.length === 0) {
    return result;
  }
  const links = await db.teamComuna.findMany({
    where: { teamId: { in: [...new Set(teamIds)] } },
    include: { comuna: true },
  });
  const byTeam = new Map<string, { comuna?: { id: string; nombre: string } | null }[]>();
  for (const link of links) {
    const list = byTeam.get(link.teamId) ?? [];
    list.push(link);
    byTeam.set(link.teamId, list);
  }
  for (const teamId of teamIds) {
    result.set(teamId, comunasFromLinks(byTeam.get(teamId) ?? []));
  }
  return result;
}

/** Reemplaza (no suma) las comunas del usuario. Llamar dentro de una transacción. */
export async function replaceUserComunas(db: Db, userId: string, comunaIds: string[]): Promise<void> {
  await db.userComuna.deleteMany({ where: { userId } });
  if (comunaIds.length > 0) {
    await db.userComuna.createMany({ data: comunaIds.map((comunaId) => ({ userId, comunaId })) });
  }
}

/** Reemplaza (no suma) las comunas del equipo. Llamar dentro de una transacción. */
export async function replaceTeamComunas(db: Db, teamId: string, comunaIds: string[]): Promise<void> {
  await db.teamComuna.deleteMany({ where: { teamId } });
  if (comunaIds.length > 0) {
    await db.teamComuna.createMany({ data: comunaIds.map((comunaId) => ({ teamId, comunaId })) });
  }
}
