import { allCells, cellIndex, sortCells, type AvailabilityCell, type AvailabilitySlotToken } from './rules';

/**
 * SCRUM-224 · Shapes EXACTOS del contrato de gestión deportiva §3. Allowlist
 * campo a campo: de otras personas solo salen `userId` y `name` (`User.nombre`),
 * y solo para el capitán. Nunca correo. Fechas en ISO 8601 UTC.
 */
export interface AvailabilitySlotView {
  day: number;
  slot: AvailabilitySlotToken;
}

/** `GET` y `PUT /api/users/me/availability`. `updatedAt: null` = nunca la guardó. */
export interface MyAvailabilityView {
  slots: AvailabilitySlotView[];
  updatedAt: string | null;
}

export interface TeamAvailabilityMemberView {
  userId: string;
  name: string;
}

export interface TeamAvailabilitySlotView {
  day: number;
  slot: AvailabilitySlotToken;
  count: number;
  /** Quiénes pueden en esa casilla: lista (puede ser `[]`) para el capitán; `null` para un jugador. */
  members: TeamAvailabilityMemberView[] | null;
}

/** `GET /api/teams/:teamId/availability`. `slots` trae SIEMPRE las 21 casillas, en orden. */
export interface TeamAvailabilityView {
  membersTotal: number;
  membersAnswered: number;
  slots: TeamAvailabilitySlotView[];
}

export function toMyAvailabilityView(slots: readonly AvailabilityCell[], updatedAt: Date | null): MyAvailabilityView {
  return {
    slots: sortCells(slots),
    updatedAt: updatedAt === null ? null : updatedAt.toISOString(),
  };
}

/** Lo mínimo de cada miembro que necesita el resumen (el `role` no sale en la respuesta). */
export interface TeamAvailabilityMemberSource {
  userId: string;
  name: string;
  answered: boolean;
  slots: readonly AvailabilityCell[];
}

/** `includeMembers` = quien mira es el capitán del equipo. Sin default (allowlist explícita). */
export interface TeamAvailabilityViewOptions {
  includeMembers: boolean;
}

/**
 * Resumen del equipo. `members` conserva el orden recibido (ingreso al equipo).
 * Para un jugador `members` es `null` en las 21 casillas: ve cuántos, no quiénes.
 */
export function toTeamAvailabilityView(
  members: readonly TeamAvailabilityMemberSource[],
  options: TeamAvailabilityViewOptions,
): TeamAvailabilityView {
  const grid = allCells().map((cell) => ({ ...cell, who: [] as TeamAvailabilityMemberView[] }));
  for (const member of members) {
    const seen = new Set<number>();
    for (const cell of member.slots) {
      const index = cellIndex(cell);
      const target = grid[index];
      // La PK de la base impide repetidos; `seen` evita contar dos veces si igual llegaran.
      if (!target || seen.has(index)) {
        continue;
      }
      seen.add(index);
      target.who.push({ userId: member.userId, name: member.name });
    }
  }
  return {
    membersTotal: members.length,
    membersAnswered: members.filter((member) => member.answered).length,
    slots: grid.map((cell) => ({
      day: cell.day,
      slot: cell.slot,
      count: cell.who.length,
      members: options.includeMembers ? cell.who : null,
    })),
  };
}
