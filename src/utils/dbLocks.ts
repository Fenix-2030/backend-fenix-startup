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
 *   4. filas de team_invite_links (SCRUM-193: anular/crear el enlace del equipo)
 *
 * SCRUM-193 (review, B1): quien INSERTA en una tabla con FK a "Team" teniendo
 * el equipo bloqueado (aceptar una invitación da de alta un TeamMember) debe
 * usar `lockTeamForNoKeyUpdate`, NO `lockTeamForUpdate`. Todo INSERT con FK a
 * "Team" toma `FOR KEY SHARE` sobre el equipo, que choca con `FOR UPDATE` pero
 * no con `FOR NO KEY UPDATE`. Con `FOR UPDATE`, un `addMember` concurrente
 * (INSERT en autocommit, sin lock previo) dejaba su tupla en el índice único
 * (teamId, userId), quedaba esperando el `FOR KEY SHARE` de su FK, y la
 * aceptación quedaba esperando esa tupla: ciclo → 40P01 → 500.
 * `FOR NO KEY UPDATE` sigue chocando con `FOR UPDATE` (archivar, editar),
 * `FOR SHARE` (transferir capitanía, quitar miembro, partidos) y con otro
 * `FOR NO KEY UPDATE` (otra aceptación, crear/rotar enlace).
 * SCRUM-197: cargar un resultado respeta ese orden (membresía del capitán →
 * fila del partido) y no toma locks de Team.
 * SCRUM-226 (convocatoria): guardar y responder respetan ese orden y lo extienden:
 *   2. TeamMember (capitanía del que convoca / membresía del que responde)
 *   3. matches (`lockMatchShared`: FOR SHARE de la fila del partido)
 *   5. filas de match_callups
 * No toman locks de Team ni insertan filas con FK a "Team": las FKs de
 * match_callups van a match_teams y a TeamMember, y sus avisos llevan
 * `teamId: null` (lección de SCRUM-192). Quitar a un miembro borra por CASCADE
 * sus filas de match_callups ANTES de anular el enlace (paso 4); ninguna otra
 * transacción toma a la vez match_callups y team_invite_links, así que no hay ciclo.
 * SCRUM-228 (asistencia): guardar la asistencia usa el MISMO orden, con
 * match_attendance en el lugar de match_callups (paso 5): capitanía →
 * `lockMatchShared` → filas de match_attendance. Lee match_callups sin lock, no
 * la escribe, y tampoco toma locks de Team ni tiene FKs a "Team".
 *
 * SCRUM-203 (formación): guardar toma Team FOR SHARE (1) → capitanía en
 * TeamMember FOR SHARE (2) → INSERT … ON CONFLICT en team_formations. Su FK a
 * "Team" pide FOR KEY SHARE, compatible con el propio FOR SHARE y con los
 * FOR NO KEY UPDATE de otras transacciones; espera a un archivado (FOR UPDATE).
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
 * Lock exclusivo SIN bloquear la clave (FOR NO KEY UPDATE) de un equipo; `null`
 * si no existe. Es el lock de equipo para transacciones que insertan filas con
 * FK a "Team" (ver nota SCRUM-193 arriba): serializa contra archivar, rotar el
 * enlace y otras aceptaciones, sin frenar los `FOR KEY SHARE` de las FK.
 */
export async function lockTeamForNoKeyUpdate(tx: Tx, teamId: string): Promise<LockedTeamRow | null> {
  const rows = await tx.$queryRaw<LockedTeamRow[]>(
    Prisma.sql`SELECT "id", "archived" FROM "Team" WHERE "id" = ${teamId} FOR NO KEY UPDATE`,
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
 * SCRUM-224: lo usa también `PUT /users/me/availability` (reemplazo de la
 * disponibilidad). Después de este lock solo escribe `user_availability` y
 * `user_availability_slots` del MISMO usuario, que no tienen FK a "Team".
 */
export async function lockUserForUpdate(tx: Tx, userId: string): Promise<{ id: string } | null> {
  const rows = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR NO KEY UPDATE`,
  );
  return rows[0] ?? null;
}

/**
 * Bloquea (hasta el fin de la transacción) mi fila de membresía si sigo siendo
 * capitán del equipo: UPDATE no-op `role='capitan' → 'capitan'`, el mismo
 * patrón de matches/service.ts y teams/service.ts (allí duplicado a propósito;
 * SCRUM-226 lo comparte entre convocatoria y asistencia). `false` = ya no soy
 * capitán (una degradación ya commiteada da count 0; una concurrente espera).
 * `role` no integra ningún índice único completo, así que el lock de fila es
 * FOR NO KEY UPDATE: no choca con el FOR KEY SHARE de las FKs hacia TeamMember.
 */
export async function lockCaptainMembership(tx: Tx, teamId: string, userId: string): Promise<boolean> {
  const { count } = await tx.teamMember.updateMany({
    where: { teamId, userId, role: 'capitan' },
    data: { role: 'capitan' },
  });
  return count === 1;
}

export interface LockedMatchStatusRow {
  id: string;
  status: string;
  closureStatus: string | null;
}

/**
 * SCRUM-226: lock COMPARTIDO (FOR SHARE) de la fila del partido, con su estado
 * y su cierre VIGENTES; `null` si no existe. Lo toman guardar la convocatoria y
 * responderla.
 * - Choca con todo UPDATE del partido (aceptar, rechazar, cancelar: FOR NO KEY
 *   UPDATE) y con el FOR UPDATE de archivar un equipo: la ventana de la
 *   convocatoria ("propuesto o confirmado") se juzga contra el estado
 *   commiteado, y quien acepta ve la convocatoria completa o ninguna (los
 *   avisos MATCH_CALLUP salen exactamente una vez).
 * - NO choca con otro FOR SHARE: las convocatorias de los dos equipos y las
 *   respuestas de los jugadores no se frenan entre sí.
 * No se lee `startAt`: es inmutable (no hay edición de partidos), vale el leído
 * antes del lock.
 */
export async function lockMatchShared(tx: Tx, matchId: string): Promise<LockedMatchStatusRow | null> {
  const rows = await tx.$queryRaw<LockedMatchStatusRow[]>(
    Prisma.sql`SELECT "id", "status", "closureStatus" FROM "matches" WHERE "id" = ${matchId} FOR SHARE`,
  );
  return rows[0] ?? null;
}
