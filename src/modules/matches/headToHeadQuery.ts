import { Prisma } from '@prisma/client';

/**
 * SCRUM-197 (AC-6): historial cara a cara entre dos equipos. UNA consulta de
 * agregación, sin traer filas a Node.
 *
 * Solo cuentan los partidos cerrados como JUGADO (`closureStatus = 'jugado'`):
 * los "no jugados", los que están en disputa o esperando un reporte y los
 * cancelados quedan fuera.
 *
 * Plan (todo por índices existentes):
 *   match_teams a  ← match_teams_teamId_idx (teamId = teamA)
 *   match_teams b  ← PK (matchId, teamId = teamB)
 *   matches m      ← PK (id)
 * El costo es proporcional a los partidos de teamA, no al total de partidos.
 *
 * resultHome es del equipo side 'proponente' y resultAway del 'rival'; los
 * goles de teamA salen de SU side en cada partido (los equipos alternan quién
 * propone). `a.side <> b.side` descarta filas legadas o inconsistentes.
 * Todos los valores van como parámetros (`Prisma.sql`): sin concatenar input.
 */
export interface HeadToHeadRow {
  teamAWins: number;
  teamBWins: number;
  draws: number;
  played: number;
}

export function headToHeadSql(teamA: string, teamB: string): Prisma.Sql {
  return Prisma.sql`SELECT
  (COUNT(*) FILTER (WHERE (a."side" = 'proponente' AND m."resultHome" > m."resultAway") OR (a."side" = 'rival' AND m."resultAway" > m."resultHome")))::int AS "teamAWins",
  (COUNT(*) FILTER (WHERE (a."side" = 'proponente' AND m."resultHome" < m."resultAway") OR (a."side" = 'rival' AND m."resultAway" < m."resultHome")))::int AS "teamBWins",
  (COUNT(*) FILTER (WHERE m."resultHome" = m."resultAway"))::int AS "draws",
  COUNT(*)::int AS "played"
FROM "match_teams" a
JOIN "match_teams" b ON b."matchId" = a."matchId" AND b."teamId" = ${teamB}
JOIN "matches" m ON m."id" = a."matchId"
WHERE a."teamId" = ${teamA}
  AND a."side" IN ('proponente', 'rival') AND b."side" IN ('proponente', 'rival') AND a."side" <> b."side"
  AND m."status" = 'confirmado' AND m."closureStatus" = 'jugado'`;
}
