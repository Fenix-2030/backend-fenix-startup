import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import { MATCH_NOT_FOUND_MESSAGE } from '../matches/service';

/**
 * SCRUM-226 · "Asiento" de un usuario en un partido: por cuál de los dos equipos
 * actúa. Lo comparten la convocatoria y (SCRUM-228) la asistencia, que tienen la
 * misma regla de acceso (CONTRATO de gestión deportiva, §4 y §5):
 * - Solo MIEMBROS ACTUALES de uno de los dos equipos del partido. Cualquier otro
 *   (un tercero, un ex miembro, incluso el dueño del partido si ya no integra
 *   ningún equipo) recibe el MISMO 404 que un partido inexistente.
 * - Cada equipo ve y edita SOLO lo suyo. Pedir lo del rival (`teamId` de un
 *   equipo que no integro, sea o no del partido) → el mismo 404.
 * - Quien integra los dos equipos debe decir por cuál actúa: sin `teamId` →
 *   400 `TEAM_REQUIRED`. Nunca se elige un equipo por él.
 * Es una lectura SIN lock (pre-chequeo): las escrituras re-verifican la
 * membresía y el estado del partido dentro de su transacción.
 */
export const TEAM_REQUIRED_CODE = 'TEAM_REQUIRED';
export const TEAM_REQUIRED_MESSAGE = 'Integras los dos equipos del partido: indica teamId';

/** Partido + sus dos enlaces con el equipo (para el nombre). Sin cancha, sin dueño, sin correos. */
const MATCH_TEAMS_INCLUDE = { teams: { include: { team: true } } } as const;

export interface TeamSeat {
  matchId: string;
  status: string;
  /** Inmutables (no hay edición de partidos): valen los leídos antes de los locks. */
  startAt: Date;
  endAt: Date;
  /** Cierre del partido (SCRUM-197) al momento de la lectura; `null` = sin cerrar. */
  closureStatus: string | null;
  team: { id: string; name: string };
  /** Mi rol en ese equipo al momento de la lectura; las escrituras lo re-verifican bajo lock. */
  myRole: string;
}

/** El 404 plano de siempre: no distingue "no existe" de "no participas". */
export function matchNotFound(): ApiError {
  return new ApiError(404, MATCH_NOT_FOUND_MESSAGE);
}

/**
 * Resuelve por qué equipo actúa el usuario en el partido. `teamId` = el que
 * envió el cliente (`null` si no vino).
 */
export async function resolveTeamSeat(userId: string, matchId: string, teamId: string | null): Promise<TeamSeat> {
  const match = await prisma.match.findUnique({ where: { id: matchId }, include: MATCH_TEAMS_INCLUDE });
  if (!match) {
    throw matchNotFound();
  }
  const teamIds = match.teams.map((link) => link.teamId);
  const memberships =
    teamIds.length > 0
      ? await prisma.teamMember.findMany({
          where: { userId, teamId: { in: teamIds } },
          select: { teamId: true, role: true },
        })
      : [];
  // Mis asientos: los equipos del partido que integro, con mi rol en cada uno.
  const seats = match.teams.flatMap((link) => {
    const membership = memberships.find((candidate) => candidate.teamId === link.teamId);
    return membership ? [{ link, role: membership.role }] : [];
  });
  if (seats.length === 0) {
    throw matchNotFound();
  }
  let seat = seats[0];
  if (teamId !== null) {
    const chosen = seats.find((candidate) => candidate.link.teamId === teamId);
    if (!chosen) {
      // Equipo rival (o ajeno al partido): nadie ve lo de otro equipo.
      throw matchNotFound();
    }
    seat = chosen;
  } else if (seats.length > 1) {
    throw new ApiError(400, TEAM_REQUIRED_MESSAGE, [
      { field: 'teamId', code: TEAM_REQUIRED_CODE, message: TEAM_REQUIRED_MESSAGE },
    ]);
  }
  return {
    matchId: match.id,
    status: match.status,
    startAt: match.startAt,
    endAt: match.endAt,
    closureStatus: match.closureStatus,
    team: { id: seat.link.teamId, name: seat.link.team.name },
    myRole: seat.role,
  };
}
