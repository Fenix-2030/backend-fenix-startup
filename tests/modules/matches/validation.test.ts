import {
  validateCreateMatch,
  validateListMatchesQuery,
  validateUpdateMatch,
} from '../../../src/modules/matches/validation';

const NOW = new Date('2026-10-20T12:00:00.000Z');
const VALID_START = '2030-01-15T18:00:00.000Z';
const VALID_END = '2030-01-15T19:00:00.000Z';

const VALID_BODY = {
  sport: 'futbol',
  venueId: 'venue-123',
  startAt: VALID_START,
  endAt: VALID_END,
  teamIds: ['team-123'],
};

describe('validateCreateMatch (SCRUM-17, AC-02)', () => {
  it('acepta el body válido y devuelve Dates parseadas y teamIds normalizado', () => {
    const { errors, value } = validateCreateMatch(VALID_BODY, NOW);

    expect(errors).toEqual([]);
    expect(value).toEqual({
      sport: 'futbol',
      venueId: 'venue-123',
      startAt: new Date(VALID_START),
      endAt: new Date(VALID_END),
      teamIds: ['team-123'],
    });
  });

  it('acepta offset numérico de ISO 8601 (no solo Z)', () => {
    const { errors, value } = validateCreateMatch(
      { ...VALID_BODY, startAt: '2030-01-15T15:00:00-03:00', endAt: '2030-01-15T16:00:00-03:00' },
      NOW,
    );

    expect(errors).toEqual([]);
    expect(value?.startAt.toISOString()).toBe('2030-01-15T18:00:00.000Z');
  });

  it('rechaza startAt exactamente en `now` (debe ser estrictamente futuro)', () => {
    const { errors, value } = validateCreateMatch(
      { ...VALID_BODY, startAt: '2026-10-20T12:00:00.000Z', endAt: '2026-10-20T13:00:00.000Z' },
      NOW,
    );

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'startAt' })]),
    );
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
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'startAt' })]),
    );
  });

  it.each([
    { desc: 'endAt anterior', endAt: '2030-01-15T17:00:00.000Z' },
    { desc: 'endAt igual a startAt', endAt: VALID_START },
  ])('rechaza $desc con error en endAt', ({ endAt }) => {
    const { errors, value } = validateCreateMatch({ ...VALID_BODY, endAt }, NOW);

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'endAt' })]),
    );
  });

  it.each([
    { desc: 'vacío', teamIds: [] },
    { desc: '3 ids', teamIds: ['a', 'b', 'c'] },
    { desc: 'ids repetidos', teamIds: ['a', 'a'] },
    { desc: 'entradas no string', teamIds: ['a', 42] },
    { desc: 'no array', teamIds: 'a' },
    { desc: 'id malformado', teamIds: ['../a'] },
  ])('rechaza teamIds $desc con error en teamIds', ({ teamIds }) => {
    const { errors, value } = validateCreateMatch({ ...VALID_BODY, teamIds }, NOW);

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'teamIds' })]),
    );
  });

  it('acumula errors por campo cuando fallan varios a la vez', () => {
    const { errors, value } = validateCreateMatch(
      { sport: 'tenis', venueId: '../etc', startAt: 'x', endAt: 'y', teamIds: [] },
      NOW,
    );

    expect(value).toBeNull();
    const fields = (errors as { field: string }[]).map((e) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['sport', 'venueId', 'startAt', 'endAt', 'teamIds']));
  });
});

describe('validateUpdateMatch (SCRUM-17, AC-05/AC-06)', () => {
  it('PATCH {} devuelve error en body (≥1 campo)', () => {
    const { errors, value } = validateUpdateMatch({});

    expect(value).toBeNull();
    expect(errors).toEqual([{ field: 'body', message: expect.any(String) }]);
  });

  it('acepta parcial con un solo campo', () => {
    const { errors, value } = validateUpdateMatch({ startAt: VALID_START });

    expect(errors).toEqual([]);
    expect(value).toEqual({ startAt: new Date(VALID_START) });
  });

  it('acepta status "confirmado" como única transición', () => {
    const { errors, value } = validateUpdateMatch({ status: 'confirmado' });

    expect(errors).toEqual([]);
    expect(value).toEqual({ status: 'confirmado' });
  });

  it.each([
    { desc: '"propuesto"', status: 'propuesto' },
    { desc: '"cancelado"', status: 'cancelado' },
    { desc: 'fuera del enum', status: 'jugado' },
    { desc: 'mayúsculas', status: 'CONFIRMADO' },
    { desc: 'no string', status: 1 },
  ])('rechaza status $desc con error en status', ({ status }) => {
    const { errors, value } = validateUpdateMatch({ status });

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'status' })]),
    );
  });

  it('rechaza endAt ≤ startAt cuando vienen ambas fechas', () => {
    const { errors, value } = validateUpdateMatch({ startAt: VALID_START, endAt: VALID_START });

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'endAt' })]),
    );
  });

  it('acepta una sola fecha (el chequeo contra el valor guardado lo hace el servicio)', () => {
    const { errors, value } = validateUpdateMatch({ endAt: VALID_END });

    expect(errors).toEqual([]);
    expect(value).toEqual({ endAt: new Date(VALID_END) });
  });

  it('rechaza startAt en el pasado en PATCH (misma regla que POST)', () => {
    const { errors, value } = validateUpdateMatch({ startAt: '2020-01-15T18:00:00.000Z' }, NOW);

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'startAt' })]),
    );
  });

  it('rechaza fecha no ISO en PATCH', () => {
    const { errors, value } = validateUpdateMatch({ startAt: 'mañana' });

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'startAt' })]),
    );
  });

  it('rechaza teamIds inválidos en PATCH', () => {
    const { errors, value } = validateUpdateMatch({ teamIds: [] });

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'teamIds' })]),
    );
  });

  it('rechaza venueId malformado en PATCH', () => {
    const { errors, value } = validateUpdateMatch({ venueId: '../etc' });

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'venueId' })]),
    );
  });
});

describe('validateListMatchesQuery (SCRUM-17, AC-03)', () => {
  it('sin status → null (sin filtro)', () => {
    expect(validateListMatchesQuery({})).toEqual({ errors: [], value: { status: null } });
  });

  it.each(['propuesto', 'confirmado', 'cancelado'])('acepta status %s', (status) => {
    expect(validateListMatchesQuery({ status })).toEqual({
      errors: [],
      value: { status },
    });
  });

  it.each([
    { desc: 'token inválido', raw: 'x' },
    { desc: 'mayúsculas', raw: 'PROPUESTO' },
    { desc: 'no string', raw: 42 },
  ])('rechaza status $desc con error en status', ({ raw }) => {
    const { errors, value } = validateListMatchesQuery({ status: raw });

    expect(value).toBeNull();
    expect(errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field: 'status' })]),
    );
  });
});
