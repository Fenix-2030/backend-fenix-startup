import {
  addCalendarDays,
  parseCalendarDate,
  santiagoDateOf,
  startOfSantiagoDay,
} from '../../src/utils/santiagoDate';

/**
 * SCRUM-24: ventana de ocupación DST-safe en America/Santiago con Intl (sin
 * dependencias). Los cambios de hora de Chile ocurren a medianoche: en
 * septiembre el reloj salta de 00:00 a 01:00 (ese día empieza a la 01:00) y
 * en abril vuelve de 24:00 a 23:00 (el día anterior dura 25 h).
 */
describe('santiagoDate (SCRUM-24)', () => {
  it('confirma con Intl las fechas de cambio de hora usadas en los tests', () => {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Santiago',
      timeZoneName: 'shortOffset',
    });
    const offset = (iso: string): string | undefined =>
      fmt.formatToParts(new Date(iso)).find((p) => p.type === 'timeZoneName')?.value;
    // 2027-09-05 (primer domingo de septiembre): −4 → −3 a las 04:00Z.
    expect(offset('2027-09-05T03:59:00Z')).toBe('GMT-4');
    expect(offset('2027-09-05T04:00:00Z')).toBe('GMT-3');
    // 2027-04-04 (primer domingo de abril): −3 → −4 a las 03:00Z.
    expect(offset('2027-04-04T02:59:00Z')).toBe('GMT-3');
    expect(offset('2027-04-04T03:00:00Z')).toBe('GMT-4');
  });

  describe('parseCalendarDate', () => {
    it.each([
      ['2026-12-05', { year: 2026, month: 12, day: 5 }],
      ['2024-02-29', { year: 2024, month: 2, day: 29 }],
      ['0001-01-01', { year: 1, month: 1, day: 1 }],
    ])('%s es una fecha real', (raw, expected) => {
      expect(parseCalendarDate(raw)).toEqual(expected);
    });

    it.each(['2026-02-29', '2026-02-30', '2026-13-01', '2026-00-10', '2026-04-31', '2026-12-00', '0000-01-01'])(
      '%s no existe (sin rollover) → null',
      (raw) => {
        expect(parseCalendarDate(raw)).toBeNull();
      },
    );

    it.each(['05-12-2026', '2026-1-05', '2026-12-5', '2026/12/05', ' 2026-12-05', '2026-12-05T00:00', '', 'hoy'])(
      'formato inválido %j → null',
      (raw) => {
        expect(parseCalendarDate(raw)).toBeNull();
      },
    );
  });

  describe('santiagoDateOf', () => {
    it.each([
      ['2026-12-05T02:59:59.999Z', '2026-12-04'],
      ['2026-12-05T03:00:00.000Z', '2026-12-05'],
      ['2026-07-05T03:59:59.999Z', '2026-07-04'],
      ['2026-07-05T04:00:00.000Z', '2026-07-05'],
    ])('%s → %s en Chile', (iso, expected) => {
      expect(santiagoDateOf(new Date(iso))).toBe(expected);
    });
  });

  describe('startOfSantiagoDay', () => {
    it.each([
      ['2026-12-05', '2026-12-05T03:00:00.000Z'], // verano (−3)
      ['2026-07-05', '2026-07-05T04:00:00.000Z'], // invierno (−4)
      ['2027-09-04', '2027-09-04T04:00:00.000Z'], // víspera del salto
      ['2027-09-05', '2027-09-05T04:00:00.000Z'], // día del salto: empieza a la 01:00 local
      ['2027-09-06', '2027-09-06T03:00:00.000Z'],
      ['2027-04-03', '2027-04-03T03:00:00.000Z'], // día de 25 h
      ['2027-04-04', '2027-04-04T04:00:00.000Z'],
    ])('%s empieza en %s', (date, expected) => {
      const parsed = parseCalendarDate(date);
      expect(parsed).not.toBeNull();
      expect(startOfSantiagoDay(parsed!).toISOString()).toBe(expected);
    });

    it('años remotos (offset LMT con segundos): es exactamente el primer ms del día local', () => {
      const start = startOfSantiagoDay({ year: 1, month: 1, day: 1 });
      expect(santiagoDateOf(start)).toBe('0001-01-01');
      expect(santiagoDateOf(new Date(start.getTime() - 1))).toBe('0000-12-31');
    });

    it('el día del salto de septiembre dura 23 h y el de abril 25 h', () => {
      const hours = (from: string): number => {
        const d = parseCalendarDate(from)!;
        return (startOfSantiagoDay(addCalendarDays(d, 1)).getTime() - startOfSantiagoDay(d).getTime()) / 3_600_000;
      };
      expect(hours('2027-09-05')).toBe(23);
      expect(hours('2027-04-03')).toBe(25);
      expect(hours('2026-12-05')).toBe(24);
    });
  });

  describe('addCalendarDays', () => {
    it.each([
      ['2026-12-31', 1, { year: 2027, month: 1, day: 1 }],
      ['2028-02-28', 1, { year: 2028, month: 2, day: 29 }],
      ['2026-12-05', 14, { year: 2026, month: 12, day: 19 }],
      ['0099-12-31', 1, { year: 100, month: 1, day: 1 }],
    ])('%s + %i días', (date, days, expected) => {
      expect(addCalendarDays(parseCalendarDate(date)!, days)).toEqual(expected);
    });
  });
});
