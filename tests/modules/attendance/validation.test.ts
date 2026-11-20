import {
  ATTENDANCE_BODY_ERROR,
  MAX_ATTENDANCE_PLAYERS,
  PLAYER_ATTENDED_ERROR,
  PLAYER_DUPLICATED_ERROR,
  PLAYER_ITEM_ERROR,
  PLAYER_USER_ID_ERROR,
  PLAYERS_ERROR,
  TEAM_ID_ERROR,
  UNKNOWN_FIELD_ERROR,
  validateAttendanceQuery,
  validateSaveAttendance,
} from '../../../src/modules/attendance/validation';
import { REPEATED_QUERY_PARAM_ERROR, UNKNOWN_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';

/** SCRUM-228 · validación estricta de la asistencia (CONTRATO §5): lo desconocido → 400. */
describe('validación de la asistencia (SCRUM-228)', () => {
  describe('validateAttendanceQuery (GET)', () => {
    it('sin query → teamId null; con teamId válido → ese id', () => {
      expect(validateAttendanceQuery({})).toEqual({ errors: [], value: { teamId: null } });
      expect(validateAttendanceQuery(undefined)).toEqual({ errors: [], value: { teamId: null } });
      expect(validateAttendanceQuery({ teamId: 'team_1-A' })).toEqual({ errors: [], value: { teamId: 'team_1-A' } });
    });

    it('parámetro desconocido, repetido o con forma inválida → error (value null)', () => {
      expect(validateAttendanceQuery({ otro: '1' })).toEqual({
        errors: [{ field: 'otro', message: UNKNOWN_QUERY_PARAM_ERROR }],
        value: null,
      });
      expect(validateAttendanceQuery({ teamId: ['a', 'b'] })).toEqual({
        errors: [{ field: 'teamId', message: REPEATED_QUERY_PARAM_ERROR }],
        value: null,
      });
      for (const teamId of ['', 'con espacio', 'x'.repeat(65)]) {
        expect(validateAttendanceQuery({ teamId })).toEqual({ errors: [{ field: 'teamId', message: TEAM_ID_ERROR }], value: null });
      }
    });
  });

  describe('validateSaveAttendance (PUT)', () => {
    const mark = (userId: string, attended: unknown = true): Record<string, unknown> => ({ userId, attended });

    it('lista válida: true, false y null (sin marcar); con y sin teamId; lista vacía válida', () => {
      expect(validateSaveAttendance({ players: [mark('u1'), mark('u2', false), mark('u3', null)] })).toEqual({
        errors: [],
        value: {
          teamId: null,
          players: [
            { userId: 'u1', attended: true },
            { userId: 'u2', attended: false },
            { userId: 'u3', attended: null },
          ],
        },
      });
      expect(validateSaveAttendance({ teamId: 't1', players: [] })).toEqual({ errors: [], value: { teamId: 't1', players: [] } });
    });

    it.each([[null], [undefined], ['texto'], [42], [[]]])('body %p (no es un objeto) → error de body', (body) => {
      expect(validateSaveAttendance(body)).toEqual({ errors: [{ field: 'body', message: ATTENDANCE_BODY_ERROR }], value: null });
    });

    it('claves desconocidas en el body y en cada jugador → error por clave', () => {
      expect(validateSaveAttendance({ players: [], extra: 1 }).errors).toEqual([{ field: 'extra', message: UNKNOWN_FIELD_ERROR }]);
      expect(validateSaveAttendance({ players: [{ userId: 'u1', attended: true, role: 'titular' }] }).errors).toEqual([
        { field: 'players[0].role', message: UNKNOWN_FIELD_ERROR },
      ]);
      const longKey = 'k'.repeat(100);
      expect(validateSaveAttendance({ players: [], [longKey]: 1 }).errors[0].field).toHaveLength(64);
    });

    it(`players ausente, no lista o con más de ${MAX_ATTENDANCE_PLAYERS} → error de players`, () => {
      const tooMany = Array.from({ length: MAX_ATTENDANCE_PLAYERS + 1 }, (_unused, i) => mark(`u${i}`));
      for (const players of [undefined, null, 'u1', { 0: mark('u1') }, tooMany]) {
        expect(validateSaveAttendance({ players })).toEqual({ errors: [{ field: 'players', message: PLAYERS_ERROR }], value: null });
      }
      const max = Array.from({ length: MAX_ATTENDANCE_PLAYERS }, (_unused, i) => mark(`u${i}`));
      expect(validateSaveAttendance({ players: max }).value?.players).toHaveLength(MAX_ATTENDANCE_PLAYERS);
    });

    it('jugador que no es objeto, userId o attended inválidos → error con el índice', () => {
      expect(validateSaveAttendance({ players: ['u1', null, [mark('u1')]] }).errors).toEqual([
        { field: 'players[0]', message: PLAYER_ITEM_ERROR },
        { field: 'players[1]', message: PLAYER_ITEM_ERROR },
        { field: 'players[2]', message: PLAYER_ITEM_ERROR },
      ]);
      // attended estricto: ni texto, ni número, ni ausente.
      expect(
        validateSaveAttendance({ players: [mark('u1', 'true'), mark('u2', 1), { userId: 'u3' }, { userId: 7, attended: true }, mark('id inválido!')] })
          .errors,
      ).toEqual([
        { field: 'players[0].attended', message: PLAYER_ATTENDED_ERROR },
        { field: 'players[1].attended', message: PLAYER_ATTENDED_ERROR },
        { field: 'players[2].attended', message: PLAYER_ATTENDED_ERROR },
        { field: 'players[3].userId', message: PLAYER_USER_ID_ERROR },
        { field: 'players[4].userId', message: PLAYER_USER_ID_ERROR },
      ]);
    });

    it('jugador repetido → error en la segunda aparición (aunque cambie la marca)', () => {
      expect(validateSaveAttendance({ players: [mark('u1'), mark('u2'), mark('u1', false)] })).toEqual({
        errors: [{ field: 'players[2].userId', message: PLAYER_DUPLICATED_ERROR }],
        value: null,
      });
    });

    it('teamId con forma inválida → error de teamId', () => {
      for (const teamId of [7, null, '', 'a b', {}]) {
        expect(validateSaveAttendance({ players: [], teamId }).errors).toEqual([{ field: 'teamId', message: TEAM_ID_ERROR }]);
      }
    });

    it('acota la respuesta a 10 errores ante un body enorme', () => {
      const players = Array.from({ length: MAX_ATTENDANCE_PLAYERS }, () => ({ userId: 1, attended: 'x', y: 3 }));
      expect(validateSaveAttendance({ players }).errors).toHaveLength(10);
      const body = Object.fromEntries(Array.from({ length: 40 }, (_unused, i) => [`k${i}`, i]));
      expect(validateSaveAttendance({ ...body, players: [] }).errors).toHaveLength(10);
    });
  });
});
