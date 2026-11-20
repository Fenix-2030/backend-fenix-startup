import {
  BASE_ERROR,
  COORD_ERROR,
  DUPLICATE_USER_ERROR,
  FORMAT_ERROR,
  SLOTS_COUNT_ERROR,
  UNKNOWN_FIELD_ERROR,
  USER_ID_ERROR,
  validateSaveFormation,
} from '../../../src/modules/formation/validation';

function slots(count: number, overrides: Record<number, unknown> = {}): unknown[] {
  return Array.from({ length: count }, (_, i) => overrides[i] ?? { x: 10 + i, y: 50, userId: null });
}

describe('pizarra táctica — validación del PUT (SCRUM-203)', () => {
  it('body válido → value con coordenadas redondeadas a 2 decimales', () => {
    const result = validateSaveFormation({
      format: 'f5',
      base: '2-2',
      slots: slots(5, { 0: { x: 6.123456, y: 50, userId: 'user_1' } }),
    });
    expect(result.errors).toEqual([]);
    expect(result.value?.slots[0]).toEqual({ x: 6.12, y: 50, userId: 'user_1' });
    expect(result.value?.slots).toHaveLength(5);
  });

  it.each([
    [null, 'body'],
    [[], 'body'],
    ['f7', 'body'],
  ])('body %p → 400 en %s', (body, field) => {
    expect(validateSaveFormation(body).errors[0]?.field).toBe(field);
  });

  it('formato inválido', () => {
    expect(validateSaveFormation({ format: 'f6', base: '2-2', slots: [] }).errors).toContainEqual({
      field: 'format',
      message: FORMAT_ERROR,
    });
  });

  it('base de otro formato', () => {
    expect(validateSaveFormation({ format: 'f5', base: '4-4-2', slots: slots(11) }).errors).toContainEqual({
      field: 'base',
      message: BASE_ERROR,
    });
  });

  it('cantidad de cupos distinta a la base', () => {
    expect(validateSaveFormation({ format: 'f7', base: '2-3-1', slots: slots(6) }).errors).toContainEqual({
      field: 'slots',
      message: SLOTS_COUNT_ERROR,
    });
  });

  it('coordenadas fuera de 0..100, NaN o string', () => {
    const result = validateSaveFormation({
      format: 'f5',
      base: '2-2',
      slots: slots(5, { 1: { x: 101, y: 0, userId: null }, 2: { x: 1, y: -1, userId: null }, 3: { x: '5', y: 5, userId: null } }),
    });
    expect(result.value).toBeNull();
    expect(result.errors).toEqual([
      { field: 'slots[1].x', message: COORD_ERROR },
      { field: 'slots[2].y', message: COORD_ERROR },
      { field: 'slots[3].x', message: COORD_ERROR },
    ]);
  });

  it('userId inválido y jugador repetido', () => {
    const result = validateSaveFormation({
      format: 'f5',
      base: '2-2',
      slots: slots(5, {
        0: { x: 1, y: 1, userId: 'u1' },
        1: { x: 2, y: 2, userId: 'u1' },
        2: { x: 3, y: 3, userId: 'a b' },
      }),
    });
    expect(result.errors).toEqual([
      { field: 'slots[1].userId', message: DUPLICATE_USER_ERROR },
      { field: 'slots[2].userId', message: USER_ID_ERROR },
    ]);
  });

  it('claves desconocidas en el body y en un cupo', () => {
    const result = validateSaveFormation({
      format: 'f5',
      base: '2-2',
      extra: 1,
      slots: slots(5, { 0: { x: 1, y: 1, userId: null, name: 'x' } }),
    });
    expect(result.errors).toEqual([
      { field: 'extra', message: UNKNOWN_FIELD_ERROR },
      { field: 'slots[0].name', message: UNKNOWN_FIELD_ERROR },
    ]);
  });
});
