import { rejectNulReviver } from '../../src/utils/jsonBody';

describe('rejectNulReviver (SCRUM-176)', () => {
  const parse = (json: string) => JSON.parse(json, rejectNulReviver) as unknown;

  it('JSON sin NUL se parsea igual que sin reviver', () => {
    const json = '{"a":"hola ⚽","b":[1,"x",{"c":null,"d":true}],"e":"\\u200B"}';
    expect(parse(json)).toEqual(JSON.parse(json));
  });

  it('NUL en un valor (también anidado o en arrays) → SyntaxError', () => {
    expect(() => parse('{"name":"a\\u0000b"}')).toThrow(SyntaxError);
    expect(() => parse('{"x":{"y":["ok","\\u0000"]}}')).toThrow(SyntaxError);
    expect(() => parse('"\\u0000"')).toThrow(SyntaxError);
  });

  it('NUL en una clave → SyntaxError', () => {
    expect(() => parse('{"a\\u0000":1}')).toThrow(SyntaxError);
  });
});
