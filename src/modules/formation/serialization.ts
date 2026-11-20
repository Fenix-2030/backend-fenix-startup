import { positionsOf, type FormationFormat, type FormationPosition } from './rules';

/**
 * SCRUM-203 · Shape de `GET` y `PUT /api/teams/:teamId/formation` (allowlist).
 * `data` es `null` si el equipo nunca guardó una formación.
 */
export interface FormationSlotView {
  index: number;
  pos: FormationPosition;
  x: number;
  y: number;
  /** null = cupo libre (nunca asignado, o el jugador ya no es miembro). */
  userId: string | null;
}

export interface FormationView {
  format: FormationFormat;
  base: string;
  slots: FormationSlotView[];
  updatedAt: string;
}

export interface FormationSource {
  format: FormationFormat;
  base: string;
  slots: readonly { x: number; y: number; userId: string | null }[];
  updatedAt: Date;
}

/**
 * Arma la vista. Un `userId` que ya no está entre `memberIds` sale como cupo
 * libre: quien deja el equipo deja de figurar como titular en el mismo instante.
 */
export function toFormationView(source: FormationSource, memberIds: ReadonlySet<string>): FormationView {
  const positions = positionsOf(source.base);
  return {
    format: source.format,
    base: source.base,
    slots: source.slots.map((slot, index) => ({
      index,
      pos: positions[index] ?? 'MED',
      x: slot.x,
      y: slot.y,
      userId: slot.userId !== null && memberIds.has(slot.userId) ? slot.userId : null,
    })),
    updatedAt: source.updatedAt.toISOString(),
  };
}
