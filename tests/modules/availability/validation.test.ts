import {
  AVAILABILITY_DAY_MAX,
  AVAILABILITY_DAY_MIN,
  AVAILABILITY_MAX_CELLS,
  AVAILABILITY_SLOTS,
  allCells,
  cellIndex,
  isAvailabilityDay,
  isAvailabilitySlot,
  sortCells,
} from '../../../src/modules/availability/rules';
import {
  BODY_ERROR,
  CELL_ERROR,
  DAY_ERROR,
  DUPLICATE_ERROR,
  SLOTS_ERROR,
  SLOTS_MAX_ERROR,
  SLOT_ERROR,
  UNKNOWN_FIELD_ERROR,
  validateNoQuery,
  validateReplaceAvailability,
} from '../../../src/modules/availability/validation';
import { REPEATED_QUERY_PARAM_ERROR, UNKNOWN_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

/**
 * SCRUM-224 · Reglas y validación de la disponibilidad (contrato de gestión
 * deportiva §3): casilla `{ day: 1..7, slot: manana|tarde|noche }`, body
 * estricto, máximo 21, sin repetidos, `slots: []` válido.
 */
describe('disponibilidad — reglas (SCRUM-224)', () => {
  it('dominios del contrato: días 1 a 7, tres franjas en minúscula y sin tilde, 21 casillas', () => {
    expect([AVAILABILITY_DAY_MIN, AVAILABILITY_DAY_MAX]).toEqual([1, 7]);
    expect(AVAILABILITY_SLOTS).toEqual(['manana', 'tarde', 'noche']);
    expect(AVAILABILITY_MAX_CELLS).toBe(21);
  });

  it.each([1, 2, 3, 4, 5, 6, 7])('día %d es válido', (day) => {
    expect(isAvailabilityDay(day)).toBe(true);
  });

  it.each([0, 8, -1, 1.5, NaN, Infinity, '1', null, undefined, true, [1], {}])('día %p es inválido', (day) => {
    expect(isAvailabilityDay(day)).toBe(false);
  });

  it.each(['manana', 'tarde', 'noche'])('franja %s es válida', (slot) => {
    expect(isAvailabilitySlot(slot)).toBe(true);
  });

  it.each(['mañana', 'Manana', 'MANANA', ' tarde', 'noche ', '', 'madrugada', 1, null, undefined, ['tarde']])(
    'franja %p es inválida',
    (slot) => {
      expect(isAvailabilitySlot(slot)).toBe(false);
    },
  );

  it('allCells: las 21 casillas en orden (día y, dentro del día, mañana → tarde → noche), con índices 0..20', () => {
    const cells = allCells();
    expect(cells).toHaveLength(21);
    expect(cells.slice(0, 4)).toEqual([
      { day: 1, slot: 'manana' },
      { day: 1, slot: 'tarde' },
      { day: 1, slot: 'noche' },
      { day: 2, slot: 'manana' },
    ]);
    expect(cells[20]).toEqual({ day: 7, slot: 'noche' });
    expect(cells.map(cellIndex)).toEqual(Array.from({ length: 21 }, (_unused, index) => index));
  });

  it('sortCells ordena una copia y no muta la entrada', () => {
    const input = [
      { day: 7, slot: 'manana' as const },
      { day: 1, slot: 'noche' as const },
      { day: 1, slot: 'manana' as const },
    ];
    const sorted = sortCells(input);
    expect(sorted).toEqual([
      { day: 1, slot: 'manana' },
      { day: 1, slot: 'noche' },
      { day: 7, slot: 'manana' },
    ]);
    expect(input[0]).toEqual({ day: 7, slot: 'manana' });
    expect(sorted[0]).not.toBe(input[2]);
  });
});

describe('disponibilidad — validateReplaceAvailability (SCRUM-224)', () => {
  const ok = (body: unknown) => validateReplaceAvailability(body);

  it('`slots: []` es válido ("no puedo ningún día")', () => {
    expect(ok({ slots: [] })).toEqual({ errors: [], value: { slots: [] } });
  });

  it('devuelve las casillas ordenadas y solo con day y slot', () => {
    const result = ok({
      slots: [
        { day: 5, slot: 'noche' },
        { day: 1, slot: 'tarde' },
        { day: 1, slot: 'manana' },
      ],
    });
    expect(result).toEqual({
      errors: [],
      value: {
        slots: [
          { day: 1, slot: 'manana' },
          { day: 1, slot: 'tarde' },
          { day: 5, slot: 'noche' },
        ],
      },
    });
  });

  it('acepta las 21 casillas', () => {
    const result = ok({ slots: allCells() });
    expect(result.errors).toEqual([]);
    expect(result.value?.slots).toEqual(allCells());
  });

  it.each([undefined, null, 'slots', 7, true, [], [{ day: 1, slot: 'manana' }]])(
    'body que no es un objeto (%p) → error en body',
    (body) => {
      expect(ok(body)).toEqual({ errors: [{ field: 'body', message: BODY_ERROR }], value: null });
    },
  );

  it.each([{}, { slots: null }, { slots: 'manana' }, { slots: { day: 1, slot: 'manana' } }, { slots: 3 }])(
    'slots ausente o que no es una lista (%p) → error en slots',
    (body) => {
      expect(ok(body)).toEqual({ errors: [{ field: 'slots', message: SLOTS_ERROR }], value: null });
    },
  );

  it('clave extra en el body → 400 con el nombre de la clave (aunque slots sea válido)', () => {
    expect(ok({ slots: [], userId: 'otro', teamId: 't' })).toEqual({
      errors: [
        { field: 'userId', message: UNKNOWN_FIELD_ERROR },
        { field: 'teamId', message: UNKNOWN_FIELD_ERROR },
      ],
      value: null,
    });
  });

  it('clave extra y slots inválido se informan juntos; la clave se recorta a 64 caracteres', () => {
    const long = 'k'.repeat(200);
    const result = ok({ [long]: 1 });
    expect(result.value).toBeNull();
    expect(result.errors).toEqual([
      { field: 'k'.repeat(64), message: UNKNOWN_FIELD_ERROR },
      { field: 'slots', message: SLOTS_ERROR },
    ]);
  });

  it('"__proto__" como clave propia del JSON es una clave desconocida más (no contamina nada)', () => {
    const body = JSON.parse('{"slots":[],"__proto__":{"admin":true}}') as unknown;
    expect(ok(body)).toEqual({ errors: [{ field: '__proto__', message: UNKNOWN_FIELD_ERROR }], value: null });
    expect(({} as { admin?: boolean }).admin).toBeUndefined();
  });

  it('más de 21 casillas → un solo error en slots, sin recorrer la lista', () => {
    const many = Array.from({ length: 5000 }, () => ({ day: 99, slot: 'x' }));
    expect(ok({ slots: many })).toEqual({ errors: [{ field: 'slots', message: SLOTS_MAX_ERROR }], value: null });
    expect(ok({ slots: [...allCells(), { day: 1, slot: 'manana' }] }).errors).toEqual([
      { field: 'slots', message: SLOTS_MAX_ERROR },
    ]);
  });

  it.each([null, 'manana', 3, ['manana'], [1, 'manana'], true])('casilla que no es un objeto (%p) → error en slots[0]', (cell) => {
    expect(ok({ slots: [cell] })).toEqual({ errors: [{ field: 'slots[0]', message: CELL_ERROR }], value: null });
  });

  it.each([0, 8, -3, 1.5, '1', null, undefined, true, [1], {}])('day inválido (%p) → error en slots[1].day', (day) => {
    const result = ok({
      slots: [
        { day: 1, slot: 'manana' },
        { day, slot: 'tarde' },
      ],
    });
    expect(result).toEqual({ errors: [{ field: 'slots[1].day', message: DAY_ERROR }], value: null });
  });

  it.each(['mañana', 'Manana', 'TARDE', 'madrugada', '', ' noche', 2, null, undefined, ['noche']])(
    'slot inválido (%p) → error en slots[0].slot',
    (slot) => {
      expect(ok({ slots: [{ day: 3, slot }] })).toEqual({
        errors: [{ field: 'slots[0].slot', message: SLOT_ERROR }],
        value: null,
      });
    },
  );

  it('casilla sin day ni slot → los dos errores', () => {
    expect(ok({ slots: [{}] }).errors).toEqual([
      { field: 'slots[0].day', message: DAY_ERROR },
      { field: 'slots[0].slot', message: SLOT_ERROR },
    ]);
  });

  it('clave extra en una casilla → 400 con su ruta, aunque day y slot sean válidos', () => {
    expect(ok({ slots: [{ day: 1, slot: 'manana', count: 9, members: [] }] })).toEqual({
      errors: [
        { field: 'slots[0].count', message: UNKNOWN_FIELD_ERROR },
        { field: 'slots[0].members', message: UNKNOWN_FIELD_ERROR },
      ],
      value: null,
    });
  });

  it('casillas repetidas → 400 en la posición de la repetida (aunque vengan separadas)', () => {
    const result = ok({
      slots: [
        { day: 2, slot: 'tarde' },
        { day: 4, slot: 'noche' },
        { day: 2, slot: 'tarde' },
        { day: 2, slot: 'tarde' },
      ],
    });
    expect(result).toEqual({
      errors: [
        { field: 'slots[2]', message: DUPLICATE_ERROR },
        { field: 'slots[3]', message: DUPLICATE_ERROR },
      ],
      value: null,
    });
  });

  it('mismo día con otra franja, o misma franja otro día, NO es repetido', () => {
    const result = ok({
      slots: [
        { day: 2, slot: 'tarde' },
        { day: 2, slot: 'noche' },
        { day: 3, slot: 'tarde' },
      ],
    });
    expect(result.errors).toEqual([]);
    expect(result.value?.slots).toHaveLength(3);
  });

  it('informa como máximo 10 errores', () => {
    const result = ok({ slots: Array.from({ length: 21 }, () => ({ day: 0, slot: 'x' })) });
    expect(result.value).toBeNull();
    expect(result.errors).toHaveLength(10);
  });

  it('los mensajes son fijos: nunca reflejan el valor recibido', () => {
    const secret = 'VALOR-PERSONAL-123';
    const results = [
      ok({ slots: [{ day: secret, slot: secret }] }),
      ok({ slots: [secret] }),
      ok({ slots: secret }),
      ok(secret),
      ok({ slots: [{ day: 1, slot: 'manana', nota: secret }] }),
    ];
    for (const result of results) {
      expect(result.value).toBeNull();
      expect(JSON.stringify(result.errors)).not.toContain(secret);
    }
  });
});

describe('disponibilidad — validateNoQuery (SCRUM-224)', () => {
  it('sin query → sin errores', () => {
    expect(validateNoQuery({})).toEqual([]);
    expect(validateNoQuery(undefined)).toEqual([]);
  });

  it('cualquier parámetro → error con su nombre (ninguno es reconocido)', () => {
    expect(validateNoQuery({ userId: 'x', week: ['1', '2'] })).toEqual([
      { field: 'userId', message: UNKNOWN_QUERY_PARAM_ERROR },
      { field: 'week', message: UNKNOWN_QUERY_PARAM_ERROR },
    ]);
    expect(JSON.stringify(validateNoQuery({ a: 'b' }))).not.toContain(REPEATED_QUERY_PARAM_ERROR);
  });
});
