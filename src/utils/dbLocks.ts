import { Prisma } from '@prisma/client';
import { TX_LOCK_TIMEOUT_MS } from '../config/transactions';

/**
 * Locks de fila explícitos compartidos por equipos y partidos (SCRUM-43).
 *
 * Por qué hacen falta: en READ COMMITTED, un `UPDATE … WHERE EXISTS (…)` solo
 * re-evalúa su WHERE sobre la versión nueva de la fila que actualiza (el
 * partido), NO sobre las filas de otras tablas de las subconsultas (p. ej.
 * `Team.archived`). Para serializar "archivar equipo" contra "aceptar /
 * proponer partido" se bloquea la fila del EQUIPO, que es el recurso común:
 *
 * - archivar toma `FOR UPDATE` sobre su equipo (exclusivo);
 * - aceptar/rechazar y proponer toman `FOR SHARE` sobre AMBOS equipos (se
 *   permiten entre sí, pero esperan a un archivado en curso y viceversa).
 *
 * Orden global de locks (sin ciclos → sin deadlocks entre estas operaciones):
 *   1. filas de Team (varias: siempre ordenadas por id)
 *   2. filas de TeamMember (membresía del solicitante)
 *   3. filas de matches (varias: ordenadas por id)
 * SCRUM-197: cargar un resultado respeta ese orden (membresía del capitán →
 * fila del partido) y no toma locks de Team.
 *
 * Todas estas funciones deben llamarse con el `tx` de una interactive
 * transaction: el lock dura hasta su COMMIT/ROLLBACK.
 */
type Tx = Prisma.TransactionClient;

/** SQL constante (sin input): SET no admite parámetros. */
export const SET_LOCK_TIMEOUT_SQL = `SET LOCAL lock_timeout = '${TX_LOCK_TIMEOUT_MS}ms'`;

/**
 * Primera sentencia de TODA interactive transaction: acota la espera de cada
 * lock de fila (ver src/config/transactions.ts). `SET LOCAL` vale solo hasta
 * el COMMIT/ROLLBACK, así que no contamina la conexión del pool.
 */
export async function setLockTimeout(tx: Tx): Promise<void> {
  await tx.$executeRawUnsafe(SET_LOCK_TIMEOUT_SQL);
}

export interface LockedTeamRow {
  id: string;
  archived: boolean;
}

/** Lock compartido (FOR SHARE) de los equipos dados, en orden de id. */
export async function lockTeamsShared(tx: Tx, teamIds: string[]): Promise<LockedTeamRow[]> {
  const ids = [...new Set(teamIds)].sort();
  if (ids.length === 0) {
    return [];
  }
  return tx.$queryRaw<LockedTeamRow[]>(
    Prisma.sql`SELECT "id", "archived" FROM "Team" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR SHARE`,
  );
}

/** Lock exclusivo (FOR UPDATE) de un equipo; `null` si no existe. */
export async function lockTeamForUpdate(tx: Tx, teamId: string): Promise<LockedTeamRow | null> {
  const rows = await tx.$queryRaw<LockedTeamRow[]>(
    Prisma.sql`SELECT "id", "archived" FROM "Team" WHERE "id" = ${teamId} FOR UPDATE`,
  );
  return rows[0] ?? null;
}

/**
 * Lock compartido de la membresía (teamId, userId) y su rol actual; `null`
 * si no es miembro. Una transferencia de capitanía concurrente (UPDATE de esa
 * fila) espera hasta el fin de la transacción, y si ya se commiteó se lee el
 * rol nuevo.
 */
export async function lockMembershipShared(
  tx: Tx,
  teamId: string,
  userId: string,
): Promise<{ role: string } | null> {
  const rows = await tx.$queryRaw<{ role: string }[]>(
    Prisma.sql`SELECT "role" FROM "TeamMember" WHERE "teamId" = ${teamId} AND "userId" = ${userId} FOR SHARE`,
  );
  return rows[0] ?? null;
}

/**
 * Lock exclusivo, en orden de id, de los partidos `propuesto` del equipo
 * (enviados o recibidos). Fija un orden determinista antes del `updateMany`
 * para que dos archivados concurrentes con propuestas en común no se
 * bloqueen en orden cruzado.
 */
export async function lockPendingMatchesOfTeam(tx: Tx, teamId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT m."id" FROM "matches" m JOIN "match_teams" mt ON mt."matchId" = m."id" WHERE mt."teamId" = ${teamId} AND m."status" = 'propuesto' ORDER BY m."id" FOR UPDATE OF m`,
  );
  return rows.map((row) => row.id);
}

export interface LockedMatchClosureRow {
  id: string;
  status: string;
  closureStatus: string | null;
}

/**
 * SCRUM-197: lock de la fila del partido para cargar un resultado, con el
 * estado VIGENTE del cierre; `null` si no existe. No se lee `endAt`: es
 * inmutable (no hay edición de partidos), vale el leído antes del lock.
 * Serializa los reportes de los dos capitanes del mismo partido: el segundo
 * espera al COMMIT del primero y recién ahí lee los reportes, así que ve el del
 * otro y no hay doble cierre ni dos reportes iguales sin cerrar.
 * FOR NO KEY UPDATE (y no FOR UPDATE): es el mismo lock que toma un UPDATE
 * normal, así que serializa también contra cancelar/aceptar, pero no bloquea
 * los INSERT con FK hacia `matches` (publicaciones del muro: FOR KEY SHARE).
 */
export async function lockMatchForResult(tx: Tx, matchId: string): Promise<LockedMatchClosureRow | null> {
  const rows = await tx.$queryRaw<LockedMatchClosureRow[]>(
    Prisma.sql`SELECT "id", "status", "closureStatus" FROM "matches" WHERE "id" = ${matchId} FOR NO KEY UPDATE`,
  );
  return rows[0] ?? null;
}

/**
 * Lock de la fila del usuario (FOR NO KEY UPDATE); `null` si no existe
 * (SCRUM-45). Serializa dos reemplazos concurrentes de sus comunas
 * (`PUT /users/me/comunas`): sin él, en READ COMMITTED dos `deleteMany` +
 * `createMany` cruzados podían dejar la UNIÓN de ambos sets (> 5 comunas).
 * NO KEY UPDATE (y no FOR UPDATE) para no bloquear los INSERT con FK hacia
 * `users` (toman FOR KEY SHARE): crear equipo, addMember, venues, matches.
 * Queda FUERA del orden global Team → TeamMember → matches; es seguro porque
 * la transacción del PUT no toma ningún otro lock después de éste.
 */
export async function lockUserForUpdate(tx: Tx, userId: string): Promise<{ id: string } | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR NO KEY UPDATE`,
  );
  return rows[0] ?? null;
}
