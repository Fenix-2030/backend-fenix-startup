import {
  REPEATED_QUERY_PARAM_ERROR,
  UNKNOWN_QUERY_PARAM_ERROR,
  rejectUnknownQuery,
} from '../../src/utils/queryParams';

describe('rejectUnknownQuery (SCRUM-92, unit)', () => {
  const ALLOWED = ['from', 'days'] as const;

  it('query vacía o con solo params permitidos (texto) → sin errores', () => {
    expect(rejectUnknownQuery({}, ALLOWED)).toEqual([]);
    expect(rejectUnknownQuery({ from: '2026-11-03', days: '7' }, ALLOWED)).toEqual([]);
    expect(rejectUnknownQuery({ days: '' }, ALLOWED)).toEqual([]);
  });

  it('query no-objeto (defensivo) → sin errores', () => {
    expect(rejectUnknownQuery(undefined, ALLOWED)).toEqual([]);
    expect(rejectUnknownQuery(null, ALLOWED)).toEqual([]);
    expect(rejectUnknownQuery('foo=1', ALLOWED)).toEqual([]);
  });

  it('param desconocido → error con field = nombre del param', () => {
    expect(rejectUnknownQuery({ from: '2026-11-03', foo: '1' }, ALLOWED)).toEqual([
      { field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR },
    ]);
  });

  it('desconocido con forma anidada o repetida también es desconocido', () => {
    expect(rejectUnknownQuery({ foo: ['1', '2'], bar: { x: '1' } }, ALLOWED)).toEqual([
      { field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR },
      { field: 'bar', message: UNKNOWN_QUERY_PARAM_ERROR },
    ]);
  });

  it('param permitido repetido (array) o anidado (objeto) → error de repetido en ese field', () => {
    expect(rejectUnknownQuery({ days: ['1', '2'], from: { x: 'y' } }, ALLOWED)).toEqual([
      { field: 'days', message: REPEATED_QUERY_PARAM_ERROR },
      { field: 'from', message: REPEATED_QUERY_PARAM_ERROR },
    ]);
  });

  it('el match es exacto (case-sensitive): "Days" no es "days"', () => {
    expect(rejectUnknownQuery({ Days: '7' }, ALLOWED)).toEqual([
      { field: 'Days', message: UNKNOWN_QUERY_PARAM_ERROR },
    ]);
  });

  it('nombres heredados de Object.prototype no se cuelan como permitidos', () => {
    expect(rejectUnknownQuery({ toString: '1', constructor: '1' }, ALLOWED).map((e) => e.field)).toEqual([
      'toString',
      'constructor',
    ]);
  });

  it('acota la respuesta: field recortado a 64 caracteres y máximo 10 errores', () => {
    const long = 'x'.repeat(500);
    expect(rejectUnknownQuery({ [long]: '1' }, ALLOWED)).toEqual([
      { field: 'x'.repeat(64), message: UNKNOWN_QUERY_PARAM_ERROR },
    ]);
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`p${i}`, '1']));
    expect(rejectUnknownQuery(many, ALLOWED)).toHaveLength(10);
  });
});
