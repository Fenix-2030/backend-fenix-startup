import {
  BLOCK_START_ERROR,
  START_AT_ERROR,
  START_AT_HORIZON_ERROR,
  START_AT_WINDOW_ERROR,
  isWithinStartWindow,
  validateCreateMatch,
} from '../../../src/modules/matches/validation';

/**
 * SCRUM-166: `startAt` entre 08:00 y 23:00 (ambos inclusive) en hora de Chile
 * (America/Santiago, vía Intl). Solo `startAt`; `endAt` puede cruzar la
 * medianoche. Fechas reales de los cambios de hora de Chile (AC-5).
 * La suite corre también con TZ=America/Santiago (AC-8, ver el último bloque).
 */
const NOW = new Date('2026-03-01T12:00:00.000Z'); // anterior a todas las fechas (≤ 365 d de las de 2026-2027 usadas abajo)
const NOW_2027 = new Date('2026-12-01T12:00:00.000Z');

const BASE = { sport: 'futbol', venueId: 'venue-123', proposerTeamId: 'team-a', rivalTeamId: 'team-b' };

function body(startAt: string, minutes = 90): Record<string, unknown> {
  const end = new Date(new Date(startAt).getTime() + minutes * 60_000).toISOString();
  return { ...BASE, startAt, endAt: end };
}

const WINDOW = { field: 'startAt', message: START_AT_WINDOW_ERROR };

function expectValid(startAt: string, now: Date, minutes = 90): void {
  const { errors, value } = validateCreateMatch(body(startAt, minutes), now);
  expect(errors).toEqual([]);
  expect(value?.startAt.toISOString()).toBe(new Date(startAt).toISOString());
}

function expectWindowError(startAt: string, now: Date): void {
  const { errors, value } = validateCreateMatch(body(startAt), now);
  expect(value).toBeNull();
  expect(errors).toEqual([WINDOW]);
}

describe('validateCreateMatch — ventana de inicio 08:00–23:00 hora de Chile (SCRUM-166)', () => {
  it('mensaje exacto del contrato', () => {
    expect(START_AT_WINDOW_ERROR).toBe('El partido debe empezar entre las 08:00 y las 23:00 (hora de Chile)');
  });

  it.each(['2027-07-01T12:00:00Z', '2027-07-02T03:00:00Z'])('AC-1 (invierno −04): %s → válido', (startAt) => {
    expectValid(startAt, NOW_2027);
  });

  it('AC-2: 07:30 en Chile (invierno) → error de ventana', () => {
    expectWindowError('2027-07-01T11:30:00Z', NOW_2027);
  });

  it.each([
    ['23:30', '2027-07-02T03:30:00Z'],
    ['00:00', '2027-07-02T04:00:00Z'],
    ['05:30', '2027-07-02T09:30:00Z'],
  ])('AC-3: %s en Chile (invierno) → error de ventana', (_label, startAt) => {
    expectWindowError(startAt, NOW_2027);
  });

  it('AC-4 (verano −03): 08:00 y 23:00 válidos; 07:30 y 23:30 no', () => {
    expectValid('2027-01-15T11:00:00Z', NOW_2027);
    expectWindowError('2027-01-15T10:30:00Z', NOW_2027);
    expectValid('2027-01-16T02:00:00Z', NOW_2027);
    expectWindowError('2027-01-16T02:30:00Z', NOW_2027);
  });

  it('AC-4: el mismo instante …T11:00Z es 08:00 en verano (válido) y 07:00 en invierno (rechazado)', () => {
    expectValid('2027-01-15T11:00:00Z', NOW_2027);
    expectWindowError('2027-07-01T11:00:00Z', NOW_2027);
  });

  describe('AC-5: cambios de hora reales', () => {
    it.each([
      ['2026-04-05T02:00:00Z', NOW],
      ['2026-04-05T03:00:00Z', NOW],
      ['2027-04-04T02:00:00Z', NOW_2027],
      ['2027-04-04T03:00:00Z', NOW_2027],
    ])('fin del verano: las 23:00 que ocurren dos veces (%s) son válidas', (startAt, now) => {
      expectValid(startAt, now);
    });

    it.each([
      ['2026-04-05T02:30:00Z', NOW],
      ['2026-04-05T03:30:00Z', NOW],
      ['2027-04-04T02:30:00Z', NOW_2027],
      ['2027-04-04T03:30:00Z', NOW_2027],
    ])('fin del verano: 23:30 (%s) se rechaza', (startAt, now) => {
      expectWindowError(startAt, now);
    });

    it('inicio del verano 2027 (domingo 05-09): 08:00 −03 válido, 07:30 rechazado; sábado 23:00 −04 válido', () => {
      expectValid('2027-09-05T11:00:00Z', NOW_2027);
      expectWindowError('2027-09-05T10:30:00Z', NOW_2027);
      expectValid('2027-09-05T03:00:00Z', NOW_2027);
    });

    it('inicio del verano 2026 (domingo 06-09): mismas reglas', () => {
      expectValid('2026-09-06T11:00:00Z', NOW);
      expectWindowError('2026-09-06T10:30:00Z', NOW);
      expectValid('2026-09-06T03:00:00Z', NOW);
    });
  });

  it('AC-6: 23:00 + 120 min cruza la medianoche → válido, endAt 01:00 del día siguiente', () => {
    const { errors, value } = validateCreateMatch(body('2027-07-02T03:00:00Z', 120), NOW_2027);
    expect(errors).toEqual([]);
    expect(value?.endAt.toISOString()).toBe('2027-07-02T05:00:00.000Z');
  });

  it('AC-6: 23:00 del último día del horizonte + 120 min → válido (endAt fuera del horizonte)', () => {
    // now = 2027-07-02T03:00Z (23:00 del 01-07 en Chile); horizonte inclusivo = now + 365 d.
    const now = new Date('2027-07-02T03:00:00.000Z');
    const lastStart = new Date(now.getTime() + 365 * 86_400_000).toISOString();
    expect(lastStart).toBe('2028-07-01T03:00:00.000Z'); // 23:00 del 30-06-2028 en Chile (−04)
    expectValid(lastStart, now, 120);
  });

  describe('AC-7: precedencia (un solo error de startAt)', () => {
    it('07:15 en Chile → error de bloque, no de ventana', () => {
      const { errors } = validateCreateMatch(body('2027-07-01T11:15:00Z'), NOW_2027);
      expect(errors).toEqual([{ field: 'startAt', message: BLOCK_START_ERROR }]);
    });

    it('03:00 en el pasado → START_AT_ERROR', () => {
      const { errors } = validateCreateMatch(body('2026-07-01T07:00:00Z'), NOW_2027);
      expect(errors).toEqual([{ field: 'startAt', message: START_AT_ERROR }]);
    });

    it('03:00 más allá del horizonte → START_AT_HORIZON_ERROR', () => {
      const { errors } = validateCreateMatch(body('2028-07-01T07:00:00Z'), NOW_2027);
      expect(errors).toEqual([{ field: 'startAt', message: START_AT_HORIZON_ERROR }]);
    });

    it('ventana + endAt inválido → los errores de endAt se siguen acumulando aparte', () => {
      const { errors } = validateCreateMatch({ ...BASE, startAt: '2027-07-01T11:30:00Z', endAt: 'no-fecha' }, NOW_2027);
      expect(errors.filter((e) => e.field === 'startAt')).toEqual([WINDOW]);
      expect(errors.some((e) => e.field === 'endAt')).toBe(true);
    });
  });

  it('31 inicios válidos por día (08:00…23:00) y ninguno de 23:30 a 07:30', () => {
    // 2027-07-01 en Chile = −04: 00:00 local = 04:00Z.
    const dayStart = Date.parse('2027-07-01T04:00:00Z');
    const valid: string[] = [];
    for (let slot = 0; slot < 48; slot += 1) {
      const instant = new Date(dayStart + slot * 30 * 60_000);
      if (isWithinStartWindow(instant)) {
        valid.push(`${String(Math.floor(slot / 2)).padStart(2, '0')}:${slot % 2 ? '30' : '00'}`);
      }
    }
    expect(valid).toHaveLength(31);
    expect(valid[0]).toBe('08:00');
    expect(valid[valid.length - 1]).toBe('23:00');
  });

  it(`AC-8: el resultado no depende de la zona del proceso (TZ=${process.env.TZ ?? 'sin definir'})`, () => {
    expect(isWithinStartWindow(new Date('2027-01-15T11:00:00Z'))).toBe(true);
    expect(isWithinStartWindow(new Date('2027-07-01T11:00:00Z'))).toBe(false);
  });
});
