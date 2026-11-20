import { FORMATION_BASES, isBaseOf, isFormationFormat, positionsOf, slotCountOf } from '../../../src/modules/formation/rules';

describe('pizarra táctica — reglas (SCRUM-203)', () => {
  it('3 formaciones base por formato, como pide la épica', () => {
    expect(FORMATION_BASES).toEqual({
      f5: ['1-2-1', '2-2', '2-1-1'],
      f7: ['2-3-1', '3-2-1', '3-1-2'],
      f11: ['4-4-2', '4-3-3', '3-5-2'],
    });
  });

  it.each([
    ['f5', 5],
    ['f7', 7],
    ['f11', 11],
  ] as const)('cada base de %s tiene %i cupos (arquero incluido)', (format, count) => {
    for (const base of FORMATION_BASES[format]) {
      expect(slotCountOf(base)).toBe(count);
    }
  });

  it('puestos: arquero, primera línea DEF, última DEL y las del medio MED', () => {
    expect(positionsOf('2-3-1')).toEqual(['ARQ', 'DEF', 'DEF', 'MED', 'MED', 'MED', 'DEL']);
    expect(positionsOf('2-2')).toEqual(['ARQ', 'DEF', 'DEF', 'DEL', 'DEL']);
    expect(positionsOf('1-2-1')).toEqual(['ARQ', 'DEF', 'MED', 'MED', 'DEL']);
  });

  it('formato y base: solo tokens exactos', () => {
    expect(isFormationFormat('f7')).toBe(true);
    expect(isFormationFormat('F7')).toBe(false);
    expect(isFormationFormat(7)).toBe(false);
    expect(isBaseOf('f7', '2-3-1')).toBe(true);
    expect(isBaseOf('f7', '4-4-2')).toBe(false);
    expect(isBaseOf('f5', null)).toBe(false);
  });
});
