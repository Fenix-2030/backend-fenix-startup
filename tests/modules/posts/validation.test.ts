import {
  AUDIENCE_ID_ERROR,
  AUDIENCE_TYPE_ERROR,
  BODY_ERROR,
  COMMENT_BODY_ERROR,
  CURSOR_ERROR,
  FILTER_ERROR,
  LIMIT_ERROR,
  MATCH_ID_ERROR,
  UNKNOWN_FIELD_ERROR,
  decodeCursor,
  encodeCursor,
  hasVisibleChars,
  validateCreateComment,
  validateCreatePost,
  validateFeedQuery,
  validateText,
} from '../../../src/modules/posts/validation';

const VALID = { body: 'hola', audience: { type: 'comuna', id: 'nunoa' } };

describe('posts/validation (SCRUM-170)', () => {
  describe('validateCreatePost', () => {
    it('válido: trim del texto, matchId opcional (ausente o null → null)', () => {
      expect(validateCreatePost({ ...VALID, body: '  hola  ' })).toEqual({
        errors: [],
        value: { body: 'hola', audience: { type: 'comuna', id: 'nunoa' }, matchId: null },
      });
      expect(validateCreatePost({ ...VALID, matchId: null }).value?.matchId).toBeNull();
      expect(validateCreatePost({ ...VALID, audience: { type: 'team', id: 'cteam1' }, matchId: 'cmatch1' }).value).toEqual({
        body: 'hola',
        audience: { type: 'team', id: 'cteam1' },
        matchId: 'cmatch1',
      });
    });

    it('largo en code points: 500 emojis pasan, 501 no; vacío o solo espacios no', () => {
      expect(validateCreatePost({ ...VALID, body: '⚽'.repeat(500) }).value).not.toBeNull();
      expect(validateCreatePost({ ...VALID, body: 'a'.repeat(501) }).errors).toEqual([{ field: 'body', message: BODY_ERROR }]);
      expect(validateCreatePost({ ...VALID, body: '   ' }).errors).toEqual([{ field: 'body', message: BODY_ERROR }]);
      expect(validateCreatePost({ ...VALID, body: 42 }).errors).toEqual([{ field: 'body', message: BODY_ERROR }]);
    });

    it('body que no es objeto → 400', () => {
      for (const body of [null, 'x', [VALID], undefined]) {
        expect(validateCreatePost(body).value).toBeNull();
      }
    });

    it('claves desconocidas en el body y en audience → error por clave', () => {
      const result = validateCreatePost({ ...VALID, photo: 'x', audience: { type: 'comuna', id: 'nunoa', extra: 1 } });
      expect(result.value).toBeNull();
      expect(result.errors).toEqual([
        { field: 'photo', message: UNKNOWN_FIELD_ERROR },
        { field: 'audience.extra', message: UNKNOWN_FIELD_ERROR },
      ]);
    });

    it('audience inválida: no objeto, type fuera del enum, id con basura', () => {
      expect(validateCreatePost({ body: 'x', audience: 'nunoa' }).errors[0].field).toBe('audience');
      expect(validateCreatePost({ body: 'x', audience: ['comuna'] }).errors[0].field).toBe('audience');
      expect(validateCreatePost({ body: 'x', audience: { type: 'region', id: 'x' } }).errors).toEqual([
        { field: 'audience.type', message: AUDIENCE_TYPE_ERROR },
      ]);
      expect(validateCreatePost({ body: 'x', audience: { type: 'team', id: 'a b' } }).errors).toEqual([
        { field: 'audience.id', message: AUDIENCE_ID_ERROR },
      ]);
    });

    it('SCRUM-199: con matchId el texto es opcional (ausente, null, "" o espacios → ""); sin matchId sigue obligatorio', () => {
      const withMatch = { audience: { type: 'comuna', id: 'nunoa' }, matchId: 'cmatch1' };
      for (const blank of [undefined, null, '', '   \n ']) {
        expect(validateCreatePost({ ...withMatch, body: blank }).value).toEqual({
          body: '',
          audience: { type: 'comuna', id: 'nunoa' },
          matchId: 'cmatch1',
        });
      }
      expect(validateCreatePost({ ...withMatch, body: '  ¡Ganamos!  ' }).value?.body).toBe('¡Ganamos!');
      // Con texto, la misma validación de siempre (invisibles, bidi, largo, tipo).
      for (const bad of ['\u200B', 'a\u202Eb', 'x'.repeat(501), 5]) {
        expect(validateCreatePost({ ...withMatch, body: bad }).errors).toEqual([{ field: 'body', message: BODY_ERROR }]);
      }
      // Sin partido (o con matchId inválido) el texto vacío sigue siendo error.
      expect(validateCreatePost({ audience: { type: 'comuna', id: 'nunoa' }, body: '' }).value).toBeNull();
      expect(validateCreatePost({ audience: { type: 'comuna', id: 'nunoa' }, matchId: 5 }).errors).toEqual([
        { field: 'body', message: BODY_ERROR },
        { field: 'matchId', message: MATCH_ID_ERROR },
      ]);
    });

    it('matchId inválido → error', () => {
      expect(validateCreatePost({ ...VALID, matchId: 5 }).errors).toEqual([{ field: 'matchId', message: MATCH_ID_ERROR }]);
      expect(validateCreatePost({ ...VALID, matchId: '../x' }).errors).toEqual([{ field: 'matchId', message: MATCH_ID_ERROR }]);
    });
  });

  describe('cursor', () => {
    it('round-trip encode/decode', () => {
      const cursor = { createdAt: new Date('2026-11-12T20:00:00.123Z'), id: 'cabc123' };
      expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
    });

    it.each([
      ['vacío', ''],
      ['caracteres fuera de base64url', 'a+b/c='],
      ['muy largo', 'a'.repeat(201)],
      ['sin separador', Buffer.from('nope').toString('base64url')],
      ['fecha inexistente', Buffer.from('2026-02-30T00:00:00.000Z|abc').toString('base64url')],
      ['id con basura', Buffer.from('2026-02-01T00:00:00.000Z|a b').toString('base64url')],
    ])('corrupto (%s) → null', (_label, raw) => {
      expect(decodeCursor(raw)).toBeNull();
    });
  });

  describe('validateFeedQuery', () => {
    it('defaults: filter=all, limit=20, sin cursor', () => {
      expect(validateFeedQuery({})).toEqual({ errors: [], value: { filter: 'all', limit: 20, cursor: null } });
    });

    it('acepta filter, limit y cursor válidos', () => {
      const cursor = encodeCursor({ createdAt: new Date('2026-11-12T20:00:00.000Z'), id: 'c1' });
      expect(validateFeedQuery({ filter: 'team', limit: '50', cursor }).value).toEqual({
        filter: 'team',
        limit: 50,
        cursor: { createdAt: new Date('2026-11-12T20:00:00.000Z'), id: 'c1' },
      });
    });

    it('rechaza filter, limit y cursor inválidos acumulando errores', () => {
      expect(validateFeedQuery({ filter: 'x', limit: '51', cursor: '!!' }).errors).toEqual([
        { field: 'filter', message: FILTER_ERROR },
        { field: 'limit', message: LIMIT_ERROR },
        { field: 'cursor', message: CURSOR_ERROR },
      ]);
      for (const limit of ['0', '-1', '1.5', 'abc', '1000']) {
        expect(validateFeedQuery({ limit }).errors).toEqual([{ field: 'limit', message: LIMIT_ERROR }]);
      }
    });

    it('param desconocido o repetido → 400', () => {
      expect(validateFeedQuery({ foo: '1' }).value).toBeNull();
      expect(validateFeedQuery({ limit: ['1', '2'] }).value).toBeNull();
    });
  });
  describe('validateText: invisibles, bidi y controles (SCRUM-176)', () => {
    const INVALID: Array<[string, string]> = [
      ['solo ZWSP', '\u200B'],
      ['ZWSP + espacios', '  \u200B \u200B  '],
      ['solo ZWJ/ZWNJ/LRM/RLM', '\u200C\u200D\u200E\u200F'],
      ['word joiner y BOM', '\u2060\uFEFF\u2060'],
      ['NBSP e ideográfico', '\u00A0\u3000\u2007'],
      ['Hangul filler y braille en blanco', '\u3164\u2800\u115F'],
      ['marca combinante suelta', '\u0301\uFE0F'],
      ['solo RLO', '\u202E'],
      ['RLO dentro de texto normal', 'hola \u202Emundo'],
      ['isolate bidi', 'equipo \u2067azul\u2069'],
      ['NUL dentro de texto', 'hola\u0000mundo'],
      ['solo NUL', '\u0000'],
      ['control C0 (BEL)', 'hola\u0007'],
      ['control C1 (NEL)', 'hola\u0085mundo'],
      ['DEL', 'ho\u007Fla'],
    ];

    it.each(INVALID)('%s → error en body (posts y comentarios)', (_label, body) => {
      expect(validateCreatePost({ ...VALID, body }).errors).toEqual([{ field: 'body', message: BODY_ERROR }]);
      expect(validateCreateComment({ body }).errors).toEqual([{ field: 'body', message: COMMENT_BODY_ERROR }]);
    });

    const VALID_TEXTS: Array<[string, string]> = [
      ['pregunta con emoji', '¿Alguien para una pichanga? 😀'],
      ['tildes y ñ', 'Ñuñoa: partido el sábado a las 19:00, ¡vengan!'],
      ['emoji compuesto con ZWJ', 'Familia futbolera 👨\u200D👩\u200D👧'],
      ['saltos de línea, tab y CRLF', 'Línea 1\nLínea 2\r\nLínea 3\tfin'],
      ['solo emojis', '⚽🏀'],
      ['LRM dentro de texto visible', 'hola\u200E mundo'],
      ['bandera (regional indicators)', '🇨🇱'],
      ['tilde combinante (NFD)', 'Nun\u0303oa'],
    ];

    it.each(VALID_TEXTS)('%s → se acepta igual que antes', (_label, body) => {
      expect(validateCreatePost({ ...VALID, body }).value?.body).toBe(body);
      expect(validateCreateComment({ body }).value).toEqual({ body });
    });

    it('el largo sigue contando code points del texto recortado (ZWJ incluido)', () => {
      expect(validateText('a\u200D'.repeat(150), 300, COMMENT_BODY_ERROR).value).not.toBeNull();
      expect(validateText('a\u200D'.repeat(150) + 'a', 300, COMMENT_BODY_ERROR).value).toBeNull();
    });

    it('hasVisibleChars', () => {
      expect(hasVisibleChars('\u200B \u00A0')).toBe(false);
      expect(hasVisibleChars('\u200Bx')).toBe(true);
    });
  });
});
