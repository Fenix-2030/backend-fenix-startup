/**
 * SCRUM-224 · Reglas puras de la disponibilidad semanal del jugador (contrato
 * de gestión deportiva §3). Una casilla = `{ day, slot }`:
 *   - `day` 1 a 7 (1 = lunes … 7 = domingo);
 *   - `slot` "manana" | "tarde" | "noche" (token wire en minúscula, sin tilde).
 * Las franjas son informativas (America/Santiago): mañana 08–13, tarde 13–19,
 * noche 19–23. El backend no las usa para ningún cálculo.
 * Los mismos dominios están en la base como CHECK (migración user_availability).
 */
export const AVAILABILITY_DAY_MIN = 1;
export const AVAILABILITY_DAY_MAX = 7;

export const AVAILABILITY_SLOTS = ['manana', 'tarde', 'noche'] as const;
export type AvailabilitySlotToken = (typeof AVAILABILITY_SLOTS)[number];

/** 7 días × 3 franjas. */
export const AVAILABILITY_MAX_CELLS = (AVAILABILITY_DAY_MAX - AVAILABILITY_DAY_MIN + 1) * AVAILABILITY_SLOTS.length;

export interface AvailabilityCell {
  day: number;
  slot: AvailabilitySlotToken;
}

export function isAvailabilityDay(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= AVAILABILITY_DAY_MIN && raw <= AVAILABILITY_DAY_MAX;
}

export function isAvailabilitySlot(raw: unknown): raw is AvailabilitySlotToken {
  return typeof raw === 'string' && (AVAILABILITY_SLOTS as readonly string[]).includes(raw);
}

/** Posición de la casilla en la grilla ordenada (0..20): por día y, dentro del día, mañana → tarde → noche. */
export function cellIndex(cell: AvailabilityCell): number {
  return (cell.day - AVAILABILITY_DAY_MIN) * AVAILABILITY_SLOTS.length + AVAILABILITY_SLOTS.indexOf(cell.slot);
}

/** Copia ordenada (orden de la grilla). No deduplica: eso lo rechaza la validación. */
export function sortCells(cells: readonly AvailabilityCell[]): AvailabilityCell[] {
  return cells.map((cell) => ({ day: cell.day, slot: cell.slot })).sort((a, b) => cellIndex(a) - cellIndex(b));
}

/** Las 21 casillas, en el orden del contrato. */
export function allCells(): AvailabilityCell[] {
  const cells: AvailabilityCell[] = [];
  for (let day = AVAILABILITY_DAY_MIN; day <= AVAILABILITY_DAY_MAX; day += 1) {
    for (const slot of AVAILABILITY_SLOTS) {
      cells.push({ day, slot });
    }
  }
  return cells;
}
