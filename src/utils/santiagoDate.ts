/**
 * Fechas calendario en America/Santiago (SCRUM-24), solo con `Intl` de Node
 * (ICU completo), sin dependencias.
 *
 * Chile cambia la hora a medianoche: en septiembre el reloj salta de 00:00 a
 * 01:00 (ese día empieza a la 01:00) y en abril vuelve de 24:00 a 23:00 (el
 * día anterior dura 25 h). Por eso "inicio del día local" se define como el
 * PRIMER instante cuya fecha en Chile es ese día, y se busca en vez de
 * suponer un offset fijo.
 */
export const SANTIAGO_TIME_ZONE = 'America/Santiago';

export interface CalendarDate {
  year: number;
  month: number;
  day: number;
}

const CALENDAR_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

const santiagoFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: SANTIAGO_TIME_ZONE,
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  era: 'short',
});

/** SCRUM-166: hora y minuto en Chile (reloj de 24 h, 00..23). */
const santiagoTimeFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: SANTIAGO_TIME_ZONE,
  hour: 'numeric',
  minute: 'numeric',
  hourCycle: 'h23',
});

/** Instante UTC de las 00:00 UTC de una fecha calendario (años < 100 sin el mapeo legado de Date.UTC). */
function utcMidnight(date: CalendarDate): number {
  const d = new Date(0);
  d.setUTCFullYear(date.year, date.month - 1, date.day);
  return d.getTime();
}

/** `AAAA-MM-DD` con fecha real (sin rollover de JS) → partes; si no, null. Año 0000 no existe. */
export function parseCalendarDate(raw: string): CalendarDate | null {
  const match = CALENDAR_DATE_PATTERN.exec(raw);
  if (!match) {
    return null;
  }
  const date = { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
  if (date.year < 1) {
    return null;
  }
  const check = new Date(utcMidnight(date));
  if (
    check.getUTCFullYear() !== date.year ||
    check.getUTCMonth() !== date.month - 1 ||
    check.getUTCDate() !== date.day
  ) {
    return null;
  }
  return date;
}

export function formatCalendarDate(date: CalendarDate): string {
  const pad = (n: number, width: number): string => String(n).padStart(width, '0');
  return `${pad(date.year, 4)}-${pad(date.month, 2)}-${pad(date.day, 2)}`;
}

/** Suma días de calendario (aritmética en UTC, sin husos). */
export function addCalendarDays(date: CalendarDate, days: number): CalendarDate {
  const d = new Date(utcMidnight(date) + days * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** Fecha calendario en Chile del instante dado. */
export function santiagoCalendarDateOf(instant: Date): CalendarDate {
  const parts = santiagoFormatter.formatToParts(instant);
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  const year = Number(get('year'));
  return {
    // Era antes de Cristo: año astronómico (no ocurre con fechas validadas, año ≥ 1).
    year: get('era') === 'BC' ? 1 - year : year,
    month: Number(get('month')),
    day: Number(get('day')),
  };
}

/** `AAAA-MM-DD` del instante en hora de Chile. */
export function santiagoDateOf(instant: Date): string {
  return formatCalendarDate(santiagoCalendarDateOf(instant));
}

/** < 0 si `a` es anterior a `b`, 0 si es el mismo día, > 0 si es posterior. */
export function compareDates(a: CalendarDate, b: CalendarDate): number {
  return a.year - b.year || a.month - b.month || a.day - b.day;
}

/**
 * Primer instante (precisión de ms) cuya fecha en Chile es `date`. Chile
 * siempre está detrás de UTC, así que ese instante cae en
 * (00:00Z de `date`, 00:00Z de `date` + 1 día]; la fecha local es monótona en
 * el tiempo, así que una búsqueda binaria lo encuentra en ~27 pasos.
 */
export function startOfSantiagoDay(date: CalendarDate): Date {
  let lo = utcMidnight(date); // fecha local < date
  let hi = lo + DAY_MS; // fecha local ≥ date
  while (hi - lo > 1) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (compareDates(santiagoCalendarDateOf(new Date(mid)), date) >= 0) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return new Date(hi);
}

/**
 * SCRUM-166: minutos transcurridos desde las 00:00 del reloj de Chile para el
 * instante dado (0..1439), con el offset vigente en ese instante (−03/−04),
 * vía Intl; nunca con offset fijo ni con la zona del proceso. En la noche del
 * fin del horario de verano, las 23:xx que ocurren dos veces dan el mismo valor.
 */
export function santiagoMinutesOfDay(instant: Date): number {
  const parts = Object.fromEntries(santiagoTimeFormatter.formatToParts(instant).map((p) => [p.type, p.value]));
  return Number(parts.hour) * 60 + Number(parts.minute);
}
