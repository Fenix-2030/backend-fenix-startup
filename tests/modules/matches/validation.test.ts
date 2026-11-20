import {
  END_AT_ERROR,
  FROM_QUERY_ERROR,
  LIST_MATCHES_QUERY_PARAMS,
  MATCH_STATUSES,
  START_AT_ERROR,
  validateCreateMatch,
  validateListMatchesQuery,
} from '../../../src/modules/matches/validation';
import * as validationModule from '../../../src/modules/matches/validation';
import { clock } from '../../../src/utils/clock';

// SCRUM-93: < 365 d antes de VALID_START (horizonte de startAt al crear).
const NOW = new Date('2029-10-20T12:00:00.000Z');
const VALID_START = '2030-01-15T18:00:00.000Z';
const VALID_END = '2030-01-15T19:00:00.000Z';

const VALID_BODY = {
  sport: 'futbol',
  venueId: 'venue-123',
  startAt: VALID_START,
  endAt: VALID_END,
  proposerTeamId: 'team-a',
  rivalTeamId: 'team-b',
};

function fields(errors: { field: string }[]): string[] {
  return errors.map((e) => e.field);
}

describe('validateCreateMatch (SCRUM-39, AC-04)', () => {
  it('acepta el body válido y devuelve Dates parseadas', () => {
    const { errors, value } = validateCreateMatch(VALID_BODY, NOW);

    expect(errors).toEqual([]);
    expect(value).toEqual({
      sport: 'futbol',
      venueId: 'venue-123',
      startAt: new Date(VALID_START),
      endAt: new Date(VALID_END),
      proposerTeamId: 'team-a',
      rivalTeamId: 'team-b',
      // SCRUM-233: sin `message` en el body → null.
      message: null,
    });
  });

  it('usa clock.now() por default (SCRUM-93: reloj inyectable)', () => {
    const spy = jest.spyOn(clock, 'now').mockReturnValue(NOW);
    try {
      expect(validateCreateMatch(VALID_BODY).value).not.toBeNull();
      // Un año y un día después del NOW, VALID_START ya quedó en el pasado.
      spy.mockReturnValue(new Date('2030-10-21T12:00:00.000Z'));
      expect(validateCreateMatch(VALID_BODY).errors).toEqual([{ field: 'startAt', message: START_AT_ERROR }]);
    } finally {
      spy.mockRestore();
    }
  });

  it('acepta offset numérico de ISO 8601 (no solo Z)', () => {
    const { value } = validateCreateMatch(
      { ...VALID_BODY, startAt: '2030-01-15T15:00:00-03:00', endAt: '2030-01-15T16:00:00-03:00' },
      NOW,
    );

    expect(value?.startAt.toISOString()).toBe('2030-01-15T18:00:00.000Z');
  });

  it('rechaza startAt exactamente en `now` (estrictamente futuro)', () => {
    const { errors, value } = validateCreateMatch(
      { ...VALID_BODY, startAt: '2029-10-20T12:00:00.000Z', endAt: '2029-10-20T13:00:00.000Z' },
      NOW,
    );

    expect(value).toBeNull();
    expect(fields(errors)).toEqual(['startAt']);
  });

  it.each([
    { desc: 'sin tiempo', raw: '2030-01-15' },
    { desc: 'sin segundos', raw: '2030-01-15T18:00Z' },
    { desc: 'sin zona', raw: '2030-01-15T18:00:00' },
    { desc: 'fecha de calendario inexistente', raw: '2030-13-45T18:00:00.000Z' },
    { desc: 'string no fecha', raw: 'mañana' },
    { desc: 'no string', raw: 42 },
  ])('rechaza startAt $desc con error en startAt', ({ raw }) => {
    const { errors, value } = validateCreateMatch({ ...VALID_BODY, startAt: raw }, NOW);

    expect(value).toBeNull();
    expect(fields(errors)).toContain('startAt');
  });

  describe('fechas inexistentes sin rollover de JS (SCRUM-90)', () => {
    it.each([
      { desc: '30-feb', raw: '2030-02-30T19:00:00.000Z' },
      { desc: '31-abr', raw: '2030-04-31T19:00:00.000Z' },
      { desc: '29-feb de año no bisiesto (2031)', raw: '2031-02-29T19:00:00.000Z' },
      { desc: 'hora 24:30', raw: '2030-01-15T24:30:00.000Z' },
      { desc: 'hora 24:00 (rollover al día siguiente)', raw: '2030-01-15T24:00:00.000Z' },
      { desc: '30-feb con offset numérico', raw: '2030-02-30T19:00:00-03:00' },
      { desc: '31-abr con offset positivo', raw: '2030-04-31T01:00:00+05:30' },
    ])('rechaza startAt $desc con el mismo error de formato', ({ raw }) => {
      const { errors, value } = validateCreateMatch(
        { ...VALID_BODY, startAt: raw, endAt: '2030-06-01T19:00:00.000Z' },
        NOW,
      );

      expect(value).toBeNull();
      expect(errors).toEqual([{ field: 'startAt', message: START_AT_ERROR }]);
    });

    it.each([
      { desc: '30-feb', raw: '2030-02-30T20:00:00.000Z' },
      { desc: '31-abr', raw: '2030-04-31T20:00:00.000Z' },
      { desc: '29-feb de año no bisiesto (2031)', raw: '2031-02-29T20:00:00.000Z' },
      { desc: 'hora 24:30', raw: '2030-01-15T24:30:00.000Z' },
      { desc: 'hora 24:00 (rollover al día siguiente)', raw: '2030-01-15T24:00:00.000Z' },
    ])('rechaza endAt $desc con el mismo error de formato', ({ raw }) => {
      const { errors, value } = validateCreateMatch({ ...VALID_BODY, endAt: raw }, NOW);

      expect(value).toBeNull();
      expect(errors).toEqual([{ field: 'endAt', message: END_AT_ERROR }]);
    });

    it.each([
      { desc: '29-feb de año bisiesto (2032)', start: '2032-02-29T19:00:00.000Z', end: '2032-02-29T20:30:00.000Z' },
      { desc: '31-dic 23:30', start: '2030-12-31T23:30:00.000Z', end: '2031-01-01T00:30:00.000Z' },
      { desc: 'offset que cruza el día en UTC', start: '2030-02-28T22:00:00-03:00', end: '2030-02-28T23:00:00-03:00' },
      { desc: 'offset positivo que retrocede el día en UTC', start: '2030-03-01T01:00:00+05:30', end: '2030-03-01T02:00:00+05:30' },
    ])('acepta la fecha límite válida $desc sin alterarla', ({ start, end }) => {
      // SCRUM-93: `now` a 30 días del partido, dentro del horizonte de 365 d.
      const now = new Date(Date.parse(start) - 30 * 86_400_000);
      const { errors, value } = validateCreateMatch({ ...VALID_BODY, startAt: start, endAt: end }, now);

      expect(errors).toEqual([]);
      expect(value?.startAt.getTime()).toBe(new Date(start).getTime());
      expect(value?.endAt.getTime()).toBe(new Date(end).getTime());
    });
  });

  it.each([
    { desc: 'endAt anterior', endAt: '2030-01-15T17:00:00.000Z' },
    { desc: 'endAt igual a startAt', endAt: VALID_START },
    { desc: 'endAt no ISO', endAt: 'x' },
  ])('rechaza $desc con error en endAt', ({ endAt }) => {
    const { errors, value } = validateCreateMatch({ ...VALID_BODY, endAt }, NOW);

    expect(value).toBeNull();
    expect(fields(errors)).toEqual(['endAt']);
  });

  it.each([
    { desc: 'proposerTeamId ausente', patch: { proposerTeamId: undefined }, field: 'proposerTeamId' },
    { desc: 'proposerTeamId malformado', patch: { proposerTeamId: '../a' }, field: 'proposerTeamId' },
    { desc: 'proposerTeamId no string', patch: { proposerTeamId: ['a'] }, field: 'proposerTeamId' },
    { desc: 'rivalTeamId ausente', patch: { rivalTeamId: undefined }, field: 'rivalTeamId' },
    { desc: 'rivalTeamId demasiado largo', patch: { rivalTeamId: 'x'.repeat(65) }, field: 'rivalTeamId' },
    { desc: 'mismo id en los dos lados', patch: { rivalTeamId: 'team-a' }, field: 'rivalTeamId' },
    { desc: 'teamIds presente', patch: { teamIds: ['team-a', 'team-b'] }, field: 'teamIds' },
    { desc: 'teamIds presente aunque sea null', patch: { teamIds: null }, field: 'teamIds' },
  ])('rechaza $desc con error en $field', ({ patch, field }) => {
    const { errors, value } = validateCreateMatch({ ...VALID_BODY, ...patch }, NOW);

    expect(value).toBeNull();
    expect(fields(errors)).toEqual([field]);
  });

  it('acumula errors por campo cuando fallan varios a la vez', () => {
    const { errors, value } = validateCreateMatch(
      { sport: 'tenis', venueId: '../etc', startAt: 'x', endAt: 'y', teamIds: [] },
      NOW,
    );

    expect(value).toBeNull();
    expect(fields(errors)).toEqual(
      expect.arrayContaining(['sport', 'venueId', 'proposerTeamId', 'rivalTeamId', 'teamIds', 'startAt', 'endAt']),
    );
  });

  it.each([null, undefined, 'string', 42])('body no objeto (%p) → errores, sin lanzar', (body) => {
    const { errors, value } = validateCreateMatch(body, NOW);

    expect(value).toBeNull();
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('validateListMatchesQuery (SCRUM-39, AC-17)', () => {
  it('sin params → defaults scope=all, status=null, limit=20, offset=0', () => {
    expect(validateListMatchesQuery({})).toEqual({
      errors: [],
      value: { scope: 'all', status: null, limit: 20, offset: 0 },
    });
  });

  it('query no objeto → defaults', () => {
    expect(validateListMatchesQuery(undefined).value).toEqual({ scope: 'all', status: null, limit: 20, offset: 0 });
  });

  it.each(['all', 'received', 'sent'])('acepta scope=%s', (scope) => {
    expect(validateListMatchesQuery({ scope }).value?.scope).toBe(scope);
  });

  it('el enum de status es el completo (incluye rechazado)', () => {
    expect(MATCH_STATUSES).toEqual(['propuesto', 'confirmado', 'rechazado', 'cancelado']);
    for (const status of MATCH_STATUSES) {
      expect(validateListMatchesQuery({ status }).value?.status).toBe(status);
    }
  });

  it.each([
    { limit: '1', offset: '0' },
    { limit: '50', offset: '999' },
    { limit: '007', offset: '00' },
  ])('acepta limit=$limit offset=$offset', ({ limit, offset }) => {
    const { value } = validateListMatchesQuery({ limit, offset });
    expect(value?.limit).toBe(Number(limit));
    expect(value?.offset).toBe(Number(offset));
  });

  it.each([
    { query: { scope: 'x' }, field: 'scope' },
    { query: { scope: ['all', 'sent'] }, field: 'scope' },
    { query: { status: 'X' }, field: 'status' },
    { query: { status: ['propuesto'] }, field: 'status' },
    { query: { limit: '0' }, field: 'limit' },
    { query: { limit: '51' }, field: 'limit' },
    { query: { limit: '-1' }, field: 'limit' },
    { query: { limit: '1e1' }, field: 'limit' },
    { query: { limit: ' 5' }, field: 'limit' },
    { query: { limit: '' }, field: 'limit' },
    { query: { limit: ['1', '2'] }, field: 'limit' },
    { query: { offset: '-1' }, field: 'offset' },
    { query: { offset: '1.5' }, field: 'offset' },
    { query: { offset: '2147483648' }, field: 'offset' },
    { query: { offset: '99999999999' }, field: 'offset' },
  ])('rechaza $query con error en $field', ({ query, field }) => {
    const { errors, value } = validateListMatchesQuery(query);

    expect(value).toBeNull();
    expect(fields(errors)).toEqual([field]);
  });

  it('acumula errores de varios params', () => {
    const { errors } = validateListMatchesQuery({ scope: 'x', status: 'y', limit: '0', offset: '-1' });
    expect(fields(errors)).toEqual(['scope', 'status', 'limit', 'offset']);
  });

  describe('from (SCRUM-175)', () => {
    it('sin from → la clave no existe en el value (retrocompatible)', () => {
      expect('from' in (validateListMatchesQuery({}).value ?? {})).toBe(false);
    });

    it.each([
      ['2026-11-13T10:00:00Z', '2026-11-13T10:00:00.000Z'],
      ['2026-11-13T10:00:00.500Z', '2026-11-13T10:00:00.500Z'],
      ['2026-11-13T07:00:00-03:00', '2026-11-13T10:00:00.000Z'],
      ['2020-01-01T00:00:00+00:00', '2020-01-01T00:00:00.000Z'],
    ])('acepta from=%s (puede ser pasado)', (raw, iso) => {
      const { errors, value } = validateListMatchesQuery({ from: raw });
      expect(errors).toEqual([]);
      expect(value?.from?.toISOString()).toBe(iso);
    });

    it.each([
      '2026-02-30T10:00:00Z',
      '2026-11-13T24:00:00Z',
      'ayer',
      '2026-11-13T10:00Z',
      '2026-11-13',
      '2026-11-13T10:00:00',
      '',
    ])('rechaza from=%j con FROM_QUERY_ERROR', (raw) => {
      expect(validateListMatchesQuery({ from: raw })).toEqual({
        errors: [{ field: 'from', message: FROM_QUERY_ERROR }],
        value: null,
      });
    });

    it('el mensaje del contrato es exacto', () => {
      expect(FROM_QUERY_ERROR).toBe('from debe ser una fecha ISO 8601');
    });

    it('repetido o anidado → 400 en from por rejectUnknownQuery', () => {
      for (const from of [['a', 'b'], { x: '1' }]) {
        const { errors, value } = validateListMatchesQuery({ from });
        expect(value).toBeNull();
        expect(fields(errors)).toEqual(['from']);
      }
    });

    it('LIST_MATCHES_QUERY_PARAMS incluye from', () => {
      expect(LIST_MATCHES_QUERY_PARAMS).toContain('from');
    });
  });

  it('la validación de update (PATCH) fue eliminada (AC-12)', () => {
    expect('validateUpdateMatch' in validationModule).toBe(false);
  });
});
