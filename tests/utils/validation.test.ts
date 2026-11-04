import { ApiError } from '../../src/utils/httpError';
import { asRecord, isHttpUrl, parseIdParam } from '../../src/utils/validation';

describe('asRecord', () => {
  it('devuelve el mismo objeto', () => {
    const body = { a: 1 };
    expect(asRecord(body)).toBe(body);
  });

  it('un array se trata como objeto (misma conducta previa)', () => {
    const arr = [1, 2];
    expect(asRecord(arr)).toBe(arr);
  });

  it.each([null, undefined, 'texto', 5, true])('%p → {}', (value) => {
    expect(asRecord(value)).toEqual({});
  });
});

describe('isHttpUrl', () => {
  it.each(['http://a.com/x.png', 'https://a.com/x.png'])('acepta %s', (url) => {
    expect(isHttpUrl(url)).toBe(true);
  });

  it.each(['ftp://a.com/x.png', 'javascript:alert(1)', 'no es una url', ''])('rechaza %p', (url) => {
    expect(isHttpUrl(url)).toBe(false);
  });
});

describe('parseIdParam', () => {
  const PATTERN = /^[a-z0-9]{1,5}$/;

  it('devuelve el id si coincide con el patrón', () => {
    expect(parseIdParam('abc1', PATTERN, 'id inválido')).toBe('abc1');
  });

  it('lanza ApiError 400 con el mensaje dado si no coincide', () => {
    expect.assertions(3);
    try {
      parseIdParam('NO VALE', PATTERN, 'id inválido');
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
      expect((err as ApiError).message).toBe('id inválido');
    }
  });
});
