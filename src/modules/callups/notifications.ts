import { notifyMany, type NotifyInput, type NotifyTx } from '../notifications/emitter';

/**
 * SCRUM-226 · MATCH_CALLUP al CONFIRMARSE el partido (CONTRATO §4).
 *
 * Una convocatoria armada con el partido `propuesto` no avisa a nadie: todavía
 * no hay partido. Cuando el rival acepta, se avisa a TODOS los convocados de
 * los dos equipos. Se llama DENTRO de la transacción de aceptar
 * (matches/service.ts → `respond`), después del UPDATE que confirma el partido.
 *
 * Locks: NINGUNO nuevo. Solo lee (sin lock) las convocatorias y los capitanes, y
 * hace UN INSERT en `notifications` con `teamId: null` (lección de SCRUM-192: la
 * FK a "Team" tomaría FOR KEY SHARE sobre el equipo). Las FKs de ese INSERT
 * (usuarios y el partido, que esta transacción ya tiene bloqueado por su UPDATE)
 * son las mismas que ya tomaba el aviso CHALLENGE_ACCEPTED.
 *
 * Exactamente una vez: guardar la convocatoria toma FOR SHARE sobre la fila del
 * partido, que choca con el UPDATE de aceptar. O el guardado commiteó antes (y
 * esta lectura, una sentencia nueva en READ COMMITTED, ya lo ve), o espera a
 * este COMMIT, ve el partido `confirmado` y avisa solo a quienes agregue.
 *
 * - Actor = capitán ACTUAL del equipo que convoca ("tu capitán te convocó"); el
 *   capitán convocado por sí mismo no recibe aviso (nunca al propio actor).
 * - Quien acepta tampoco recibe el suyo: el evento lo originó él.
 * - Quien está convocado en los dos equipos recibe uno solo.
 */
export async function notifyCallupsOnAccept(tx: NotifyTx, matchId: string, acceptedById: string): Promise<number> {
  const rows = await tx.matchCallup.findMany({
    where: { matchId },
    select: { teamId: true, userId: true },
    orderBy: [{ teamId: 'asc' }, { userId: 'asc' }],
  });
  if (rows.length === 0) {
    return 0;
  }
  const captainByTeam = new Map<string, string | null>();
  for (const teamId of new Set(rows.map((row) => row.teamId))) {
    const captain = await tx.teamMember.findFirst({ where: { teamId, role: 'capitan' }, select: { userId: true } });
    captainByTeam.set(teamId, captain?.userId ?? null);
  }
  const inputs: NotifyInput[] = rows
    .filter((row) => row.userId !== acceptedById)
    .map((row) => ({
      userId: row.userId,
      type: 'MATCH_CALLUP',
      actorId: captainByTeam.get(row.teamId) ?? null,
      matchId,
      teamId: null,
    }));
  return notifyMany(tx, inputs);
}
