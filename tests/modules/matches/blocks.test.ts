import {
  BLOCK_DURATION_ERROR,
  BLOCK_START_ERROR,
  END_AT_ERROR,
  START_AT_ERROR,
  validateCreateMatch,
} from '../../../src/modules/matches/validation';

/**
 * SCRUM-24 (R3): bloques de inicio :00/:30 y duración de 60, 90 o 120 min.
 * Los minutos se evalúan sobre el instante UTC (America/Santiago usa offsets
 * de horas enteras, así que :00/:30 en UTC es :00/:30 en hora de Chile).
 */
// SCRUM-93: < 365 d antes de las fechas de 2030 (horizonte de startAt al crear).
const NOW = new Date('2029-10-20T12:00:00.000Z');

const BASE = {
  sport: 'futbol',
  venueId: 'venue-123',
  proposerTeamId: 'team-a',
  rivalTeamId: 'team-b',
};

function body(startAt: string, endAt: string): Record<string, unknown> {
  return { ...BASE, startAt, endAt };
}

describe('validateCreateMatch — bloques (SCRUM-24, AC-01..AC-03)', () => {
  it('mensajes del contrato', () => {
    expect(BLOCK_START_ERROR).toBe('El partido debe empezar en punto o y media (por ejemplo 19:00 o 19:30)');
    expect(BLOCK_DURATION_ERROR).toBe('La duración debe ser de 60, 90 o 120 minutos');
  });

  it('AC-01: 19:00–20:30 hora de Chile (90 min) es válido', () => {
    const { errors, value } = validateCreateMatch(
      body('2030-01-15T19:00:00-03:00', '2030-01-15T20:30:00-03:00'),
      NOW,
    );
    expect(errors).toEqual([]);
    expect(value?.startAt.toISOString()).toBe('2030-01-15T22:00:00.000Z');
  });

  it.each([
    ['2030-01-15T18:00:00.000Z', '2030-01-15T19:00:00.000Z'],
    ['2030-01-15T18:30:00.000Z', '2030-01-15T20:00:00.000Z'],
    ['2030-01-15T18:00:00Z', '2030-01-15T20:00:00Z'],
    // Invierno en Chile (−04): también horas enteras.
    ['2030-07-15T19:30:00-04:00', '2030-07-15T20:30:00-04:00'],
  ])('AC-03: inicio %s y fin %s (60/90/120) → válido', (startAt, endAt) => {
    expect(validateCreateMatch(body(startAt, endAt), NOW).errors).toEqual([]);
  });

  it.each([
    ['19:15', '2030-01-15T19:15:00-03:00', '2030-01-15T20:15:00-03:00'],
    ['19:00:30', '2030-01-15T19:00:30-03:00', '2030-01-15T20:00:30-03:00'],
    ['19:00:00.500', '2030-01-15T19:00:00.500-03:00', '2030-01-15T20:00:00.500-03:00'],
    ['19:45', '2030-01-15T19:45:00-03:00', '2030-01-15T20:45:00-03:00'],
  ])('AC-02: inicio %s → 400 en startAt con el mensaje de bloque', (_label, startAt, endAt) => {
    const { errors, value } = validateCreateMatch(body(startAt, endAt), NOW);
    expect(value).toBeNull();
    expect(errors).toEqual([{ field: 'startAt', message: BLOCK_START_ERROR }]);
  });

  it.each([45, 75, 150, 30, 61, 180])('AC-03: duración de %i min → 400 en endAt con el mensaje de duración', (minutes) => {
    const start = new Date('2030-01-15T22:00:00.000Z');
    const end = new Date(start.getTime() + minutes * 60_000);
    const { errors, value } = validateCreateMatch(body(start.toISOString(), end.toISOString()), NOW);
    expect(value).toBeNull();
    expect(errors).toEqual([{ field: 'endAt', message: BLOCK_DURATION_ERROR }]);
  });

  it('inicio fuera de bloque y duración inválida → ambos errores acumulados', () => {
    const { errors } = validateCreateMatch(
      body('2030-01-15T19:15:00-03:00', '2030-01-15T20:00:00-03:00'),
      NOW,
    );
    expect(errors).toEqual([
      { field: 'startAt', message: BLOCK_START_ERROR },
      { field: 'endAt', message: BLOCK_DURATION_ERROR },
    ]);
  });

  it('se acumula con errores de otros campos', () => {
    const { errors } = validateCreateMatch(
      { ...body('2030-01-15T19:15:00-03:00', '2030-01-15T20:15:00-03:00'), sport: 'tenis' },
      NOW,
    );
    expect(errors.map((e) => e.field)).toEqual(['sport', 'startAt']);
  });

  it('startAt en el pasado (aunque esté fuera de bloque) → solo START_AT_ERROR, sin sumar el de bloque', () => {
    const { errors } = validateCreateMatch(
      body('2020-01-15T19:15:00-03:00', '2020-01-15T20:15:00-03:00'),
      NOW,
    );
    expect(errors).toEqual([{ field: 'startAt', message: START_AT_ERROR }]);
  });

  it('startAt inválido → START_AT_ERROR; la duración no se evalúa', () => {
    const { errors } = validateCreateMatch(body('no-fecha', '2030-01-15T20:15:00-03:00'), NOW);
    expect(errors).toEqual([{ field: 'startAt', message: START_AT_ERROR }]);
  });

  it('endAt ≤ startAt → END_AT_ERROR (sin el de duración)', () => {
    const { errors } = validateCreateMatch(
      body('2030-01-15T19:00:00-03:00', '2030-01-15T18:00:00-03:00'),
      NOW,
    );
    expect(errors).toEqual([{ field: 'endAt', message: END_AT_ERROR }]);
  });

  it('endAt inválido → END_AT_ERROR (sin el de duración)', () => {
    const { errors } = validateCreateMatch(body('2030-01-15T19:00:00-03:00', '2030-01-15 20:00'), NOW);
    expect(errors).toEqual([{ field: 'endAt', message: END_AT_ERROR }]);
  });
});
