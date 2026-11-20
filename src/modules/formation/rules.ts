/**
 * SCRUM-203 · Reglas de la pizarra táctica: formatos, formaciones base y puestos.
 * Sin Prisma ni Express: lo consumen la validación, la serialización y los tests.
 */

/** Formato de fútbol (jugadores por lado), mismos tokens que `Team.format` (SCRUM-220). */
export type FormationFormat = 'f5' | 'f7' | 'f11';

/** Formaciones base por formato (épica SCRUM-203, en este orden). */
export const FORMATION_BASES: Readonly<Record<FormationFormat, readonly string[]>> = {
  f5: ['1-2-1', '2-2', '2-1-1'],
  f7: ['2-3-1', '3-2-1', '3-1-2'],
  f11: ['4-4-2', '4-3-3', '3-5-2'],
};

export type FormationPosition = 'ARQ' | 'DEF' | 'MED' | 'DEL';

export const FORMATION_FORMATS: readonly FormationFormat[] = ['f5', 'f7', 'f11'];

export function isFormationFormat(raw: unknown): raw is FormationFormat {
  return typeof raw === 'string' && (FORMATION_FORMATS as readonly string[]).includes(raw);
}

export function isBaseOf(format: FormationFormat, raw: unknown): raw is string {
  return typeof raw === 'string' && FORMATION_BASES[format].includes(raw);
}

/**
 * Puestos de una base, en el orden de los cupos: arquero y luego cada línea
 * desde atrás. La primera línea es DEF, la última DEL y las del medio MED.
 */
export function positionsOf(base: string): FormationPosition[] {
  const lines = base.split('-').map(Number);
  const out: FormationPosition[] = ['ARQ'];
  lines.forEach((count, index) => {
    const pos: FormationPosition = index === 0 ? 'DEF' : index === lines.length - 1 ? 'DEL' : 'MED';
    for (let i = 0; i < count; i += 1) {
      out.push(pos);
    }
  });
  return out;
}

/** Cupos (titulares) de una base: arquero + jugadores de campo. */
export function slotCountOf(base: string): number {
  return positionsOf(base).length;
}
