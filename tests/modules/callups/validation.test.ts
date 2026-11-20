import {
  CALLUP_BODY_ERROR,
  MAX_CALLUP_PLAYERS,
  PLAYER_DUPLICATED_ERROR,
  PLAYER_ITEM_ERROR,
  PLAYER_ROLE_ERROR,
  PLAYER_USER_ID_ERROR,
  PLAYERS_ERROR,
  RESPONSE_BODY_ERROR,
  RESPONSE_ERROR,
  TEAM_ID_ERROR,
  UNKNOWN_FIELD_ERROR,
  validateCallupQuery,
  validateCallupResponse,
  validateSaveCallup,
} from '../../../src/modules/callups/validation';
import { REPEATED_QUERY_PARAM_ERROR, UNKNOWN_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

/** SCRUM-226 · validación estricta de la convocatoria (CONTRATO §4): lo desconocido → 400. */
describe('validación de la convocatoria (SCRUM-226)', () => {
  describe('validateCallupQuery (GET)', () => {
    it('sin query → teamId null; con teamId válido → ese id', () => {
      expect(validateCallupQuery({})).toEqual({ errors: [], value: { teamId: null } });
      expect(validateCallupQuery(undefined)).toEqual({ errors: [], value: { teamId: null } });
      expect(validateCallupQuery({ teamId: 'team_1-A' })).toEqual({ errors: [], value: { teamId: 'team_1-A' } });
    });

    it('parámetro desconocido, repetido o con forma inválida → error (value null)', () => {
      expect(validateCallupQuery({ otro: '1' })).toEqual({
        errors: [{ field: 'otro', message: UNKNOWN_QUERY_PARAM_ERROR }],
        value: null,
      });
      expect(validateCallupQuery({ teamId: ['a', 'b'] })).toEqual({
        errors: [{ field: 'teamId', message: REPEATED_QUERY_PARAM_ERROR }],
        value: null,
      });
      for (const teamId of ['', 'con espacio', 'x'.repeat(65), "a'; DROP TABLE"]) {
        expect(validateCallupQuery({ teamId })).toEqual({ errors: [{ field: 'teamId', message: TEAM_ID_ERROR }], value: null });
      }
    });
  });

  describe('validateSaveCallup (PUT)', () => {
    const player = (userId: string, role: unknown = 'titular'): Record<string, unknown> => ({ userId, role });

    it('lista válida (con y sin teamId); lista vacía válida (desconvoca a todos)', () => {
      expect(validateSaveCallup({ players: [player('u1'), player('u2', 'banca')] })).toEqual({
        errors: [],
        value: { teamId: null, players: [{ userId: 'u1', role: 'titular' }, { userId: 'u2', role: 'banca' }] },
      });
      expect(validateSaveCallup({ teamId: 't1', players: [] })).toEqual({ errors: [], value: { teamId: 't1', players: [] } });
    });

    it.each([[null], [undefined], ['texto'], [42], [[]], [[{ players: [] }]]])('body %p (no es un objeto) → error de body', (body) => {
      expect(validateSaveCallup(body)).toEqual({ errors: [{ field: 'body', message: CALLUP_BODY_ERROR }], value: null });
    });

    it('claves desconocidas en el body y en cada jugador → error por clave', () => {
      expect(validateSaveCallup({ players: [], extra: 1 }).errors).toEqual([{ field: 'extra', message: UNKNOWN_FIELD_ERROR }]);
      expect(validateSaveCallup({ players: [{ userId: 'u1', role: 'banca', response: 'voy' }] }).errors).toEqual([
        { field: 'players[0].response', message: UNKNOWN_FIELD_ERROR },
      ]);
      const longKey = 'k'.repeat(100);
      expect(validateSaveCallup({ players: [], [longKey]: 1 }).errors[0].field).toHaveLength(64);
    });

    it('players ausente, no lista o con más de 30 → error de players', () => {
      const tooMany = Array.from({ length: MAX_CALLUP_PLAYERS + 1 }, (_unused, i) => player(`u${i}`));
      for (const players of [undefined, null, 'u1', { 0: player('u1') }, tooMany]) {
        expect(validateSaveCallup({ players })).toEqual({ errors: [{ field: 'players', message: PLAYERS_ERROR }], value: null });
      }
      const max = Array.from({ length: MAX_CALLUP_PLAYERS }, (_unused, i) => player(`u${i}`));
      expect(validateSaveCallup({ players: max }).value?.players).toHaveLength(MAX_CALLUP_PLAYERS);
    });

    it('jugador que no es objeto, userId o role inválidos → error con el índice', () => {
      expect(validateSaveCallup({ players: ['u1', null, [player('u1')]] }).errors).toEqual([
        { field: 'players[0]', message: PLAYER_ITEM_ERROR },
        { field: 'players[1]', message: PLAYER_ITEM_ERROR },
        { field: 'players[2]', message: PLAYER_ITEM_ERROR },
      ]);
      expect(validateSaveCallup({ players: [player('u1', 'capitan'), { userId: 7, role: 'banca' }, { role: 'titular' }, { userId: 'u4' }] }).errors).toEqual([
        { field: 'players[0].role', message: PLAYER_ROLE_ERROR },
        { field: 'players[1].userId', message: PLAYER_USER_ID_ERROR },
        { field: 'players[2].userId', message: PLAYER_USER_ID_ERROR },
        { field: 'players[3].role', message: PLAYER_ROLE_ERROR },
      ]);
      expect(validateSaveCallup({ players: [player('id inválido!')] }).errors).toEqual([
        { field: 'players[0].userId', message: PLAYER_USER_ID_ERROR },
      ]);
    });

    it('jugador repetido → error en la segunda aparición (aunque cambie el rol)', () => {
      expect(validateSaveCallup({ players: [player('u1'), player('u2'), player('u1', 'banca')] })).toEqual({
        errors: [{ field: 'players[2].userId', message: PLAYER_DUPLICATED_ERROR }],
        value: null,
      });
    });

    it('teamId con forma inválida → error de teamId', () => {
      for (const teamId of [7, null, '', 'a b', {}]) {
        expect(validateSaveCallup({ players: [], teamId }).errors).toEqual([{ field: 'teamId', message: TEAM_ID_ERROR }]);
      }
    });

    it('acota la respuesta a 10 errores ante un body enorme', () => {
      const players = Array.from({ length: MAX_CALLUP_PLAYERS }, () => ({ userId: 1, role: 2, x: 3 }));
      expect(validateSaveCallup({ players }).errors).toHaveLength(10);
      const body = Object.fromEntries(Array.from({ length: 40 }, (_unused, i) => [`k${i}`, i]));
      expect(validateSaveCallup({ ...body, players: [] }).errors).toHaveLength(10);
    });
  });

  describe('validateCallupResponse (POST)', () => {
    it('"voy" y "no_puedo" (con y sin teamId)', () => {
      expect(validateCallupResponse({ response: 'voy' })).toEqual({ errors: [], value: { teamId: null, response: 'voy' } });
      expect(validateCallupResponse({ response: 'no_puedo', teamId: 't1' })).toEqual({
        errors: [],
        value: { teamId: 't1', response: 'no_puedo' },
      });
    });

    it.each([[null], [undefined], ['voy'], [[]]])('body %p (no es un objeto) → error de body', (body) => {
      expect(validateCallupResponse(body)).toEqual({ errors: [{ field: 'body', message: RESPONSE_BODY_ERROR }], value: null });
    });

    it('respuesta ausente o fuera del enum (incluye mayúsculas y null) → error', () => {
      for (const response of [undefined, null, 'VOY', 'no puedo', 'quizas', true, 1]) {
        expect(validateCallupResponse({ response })).toEqual({ errors: [{ field: 'response', message: RESPONSE_ERROR }], value: null });
      }
    });

    it('clave desconocida o teamId inválido → error', () => {
      expect(validateCallupResponse({ response: 'voy', role: 'titular' }).errors).toEqual([
        { field: 'role', message: UNKNOWN_FIELD_ERROR },
      ]);
      expect(validateCallupResponse({ response: 'voy', teamId: 9 }).errors).toEqual([{ field: 'teamId', message: TEAM_ID_ERROR }]);
      const body = Object.fromEntries(Array.from({ length: 40 }, (_unused, i) => [`k${i}`, i]));
      expect(validateCallupResponse(body).errors).toHaveLength(10);
    });
  });
});
