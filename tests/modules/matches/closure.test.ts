import {
  buildClosureView,
  captainSeatOf,
  isMatchClosed,
  isMatchFinished,
  NOT_PLAYED_ERROR,
  NOT_PLAYED_WITH_SCORE_ERROR,
  reportBlockedReason,
  reportsAgree,
  RESULT_BODY_ERROR,
  SCORE_ERROR,
  toClosureView,
  toReportView,
  UNKNOWN_RESULT_FIELD_ERROR,
  validateResultReport,
  type ReportRow,
} from '../../../src/modules/matches/closure';
import { headToHeadSql } from '../../../src/modules/matches/headToHeadQuery';
import { canCancelMatch, type MatchRow } from '../../../src/modules/matches/serialization';
import { buildListWhere } from '../../../src/modules/matches/service';
import {
  PENDING_RESULT_QUERY_ERROR,
  SAME_TEAMS_QUERY_ERROR,
  TEAM_A_QUERY_ERROR,
  TEAM_B_QUERY_ERROR,
  validateHeadToHeadQuery,
  validateListMatchesQuery,
} from '../../../src/modules/matches/validation';
import { ApiError } from '../../../src/utils/httpError';

/**
 * SCRUM-197 (cierre del partido): lógica PURA — validación del reporte, quién
 * reporta, estados de `closure` relativos a quien consulta y filtros. Las
 * escrituras se prueban en result.test.ts (mock) y contra Postgres real en
 * tests/integration/matches.closure.int.test.ts.
 */
const START = new Date('2029-10-20T18:00:00.000Z');
const END = new Date('2029-10-20T19:00:00.000Z');
const AFTER = new Date('2029-10-20T19:00:01.000Z');
const BEFORE = new Date('2029-10-20T18:59:59.999Z');

function matchRow(overrides: Partial<MatchRow> = {}): MatchRow {
  return {
    id: 'm1',
    sport: 'futbol',
    venueId: 'v1',
    startAt: START,
    endAt: END,
    status: 'confirmado',
    ownerId: 'u-prop',
    createdAt: START,
    updatedAt: START,
    teams: [
      { matchId: 'm1', teamId: 'team-prop', side: 'proponente' },
      { matchId: 'm1', teamId: 'team-rival', side: 'rival' },
    ],
    ...overrides,
  };
}

const score = (teamId: string, home: number, away: number): ReportRow => ({ teamId, notPlayed: false, home, away });
const notPlayed = (teamId: string): ReportRow => ({ teamId, notPlayed: true, home: null, away: null });
const PROP_SEAT = { side: 'proponente' as const, myTeamId: 'team-prop', rivalTeamId: 'team-rival' };
const RIVAL_SEAT = { side: 'rival' as const, myTeamId: 'team-rival', rivalTeamId: 'team-prop' };

describe('validateResultReport (PUT /matches/:id/result)', () => {
  it.each([
    [{ home: 0, away: 0 }, { notPlayed: false, home: 0, away: 0 }],
    [{ home: 99, away: 3 }, { notPlayed: false, home: 99, away: 3 }],
    [{ home: 2, away: 1, notPlayed: false }, { notPlayed: false, home: 2, away: 1 }],
    [{ notPlayed: true }, { notPlayed: true }],
  ])('acepta %j', (body, expected) => {
    expect(validateResultReport(body)).toEqual({ errors: [], value: expected });
  });

  it('-0 se normaliza a 0', () => {
    const { value } = validateResultReport({ home: -0, away: 1 });
    expect(value).toEqual({ notPlayed: false, home: 0, away: 1 });
    expect(Object.is((value as { home: number }).home, 0)).toBe(true);
  });

  it.each([[null], [undefined], ['2-1'], [7], [[]], [[{ home: 1, away: 1 }]]])('body %j → error de body', (body) => {
    expect(validateResultReport(body)).toEqual({ errors: [{ field: 'body', message: RESULT_BODY_ERROR }], value: null });
  });

  it.each([[-1], [100], [1.5], ['3'], [null], [Number.NaN], [Number.POSITIVE_INFINITY], [true], [{}]])(
    'marcador %j → error en home y en away',
    (bad) => {
      expect(validateResultReport({ home: bad, away: 1 })).toEqual({
        errors: [{ field: 'home', message: SCORE_ERROR }],
        value: null,
      });
      expect(validateResultReport({ home: 1, away: bad })).toEqual({
        errors: [{ field: 'away', message: SCORE_ERROR }],
        value: null,
      });
    },
  );

  it('body vacío → faltan home y away', () => {
    expect(validateResultReport({}).errors).toEqual([
      { field: 'home', message: SCORE_ERROR },
      { field: 'away', message: SCORE_ERROR },
    ]);
  });

  it('notPlayed que no es booleano → error (no se interpreta "true" ni 1)', () => {
    expect(validateResultReport({ notPlayed: 'true' }).errors).toContainEqual({
      field: 'notPlayed',
      message: NOT_PLAYED_ERROR,
    });
    expect(validateResultReport({ notPlayed: 1, home: 1, away: 1 })).toEqual({
      errors: [{ field: 'notPlayed', message: NOT_PLAYED_ERROR }],
      value: null,
    });
  });

  it('notPlayed: true con marcador → error (no se adivina cuál vale)', () => {
    expect(validateResultReport({ notPlayed: true, home: 1, away: 0 })).toEqual({
      errors: [{ field: 'notPlayed', message: NOT_PLAYED_WITH_SCORE_ERROR }],
      value: null,
    });
    expect(validateResultReport({ notPlayed: true, away: 0 }).value).toBeNull();
  });

  it('campos desconocidos → error por campo, con tope de 10 y nombre recortado a 64', () => {
    expect(validateResultReport({ home: 1, away: 1, winner: 'A' })).toEqual({
      errors: [{ field: 'winner', message: UNKNOWN_RESULT_FIELD_ERROR }],
      value: null,
    });
    expect(validateResultReport({ notPlayed: true, teamId: 'x' }).value).toBeNull();
    const many: Record<string, number> = { home: 1, away: 1 };
    for (let i = 0; i < 30; i += 1) many[`extra${i}`] = i;
    expect(validateResultReport(many).errors).toHaveLength(10);
    const long = validateResultReport({ home: 1, away: 1, ['x'.repeat(200)]: 1 });
    expect(long.errors[0].field).toHaveLength(64);
  });
});

describe('reglas de cierre', () => {
  it('isMatchFinished: endAt <= now (el instante exacto de término ya cuenta)', () => {
    expect(isMatchFinished(END, BEFORE)).toBe(false);
    expect(isMatchFinished(END, END)).toBe(true);
    expect(isMatchFinished(END, AFTER)).toBe(true);
  });

  it('isMatchClosed: cualquier token no nulo es cerrado', () => {
    expect(isMatchClosed({})).toBe(false);
    expect(isMatchClosed({ closureStatus: null })).toBe(false);
    expect(isMatchClosed({ closureStatus: 'jugado' })).toBe(true);
    expect(isMatchClosed({ closureStatus: 'no_jugado' })).toBe(true);
    expect(isMatchClosed({ closureStatus: 'otro' })).toBe(true);
  });

  it('reportBlockedReason: NOT_CONFIRMED → ALREADY_CLOSED → NOT_FINISHED → null', () => {
    const codeOf = (err: ApiError | null): unknown => err?.errors?.[0]?.code;
    for (const status of ['propuesto', 'rechazado', 'cancelado']) {
      const err = reportBlockedReason({ status, endAt: END, closureStatus: null }, AFTER);
      expect(err?.status).toBe(409);
      expect(codeOf(err)).toBe('MATCH_NOT_CONFIRMED');
    }
    expect(codeOf(reportBlockedReason({ status: 'confirmado', endAt: END, closureStatus: 'jugado' }, AFTER))).toBe(
      'MATCH_ALREADY_CLOSED',
    );
    expect(codeOf(reportBlockedReason({ status: 'confirmado', endAt: END, closureStatus: null }, BEFORE))).toBe(
      'MATCH_NOT_FINISHED',
    );
    expect(reportBlockedReason({ status: 'confirmado', endAt: END, closureStatus: null }, END)).toBeNull();
    const err = reportBlockedReason({ status: 'confirmado', endAt: END, closureStatus: null }, BEFORE);
    expect(err?.errors).toEqual([{ field: 'match', code: 'MATCH_NOT_FINISHED', message: err?.message }]);
  });

  it('reportsAgree: mismo marcador campo a campo, o ambos "no se jugó"', () => {
    expect(reportsAgree(score('a', 2, 1), score('b', 2, 1))).toBe(true);
    expect(reportsAgree(score('a', 2, 1), score('b', 1, 2))).toBe(false);
    expect(reportsAgree(score('a', 2, 1), score('b', 2, 0))).toBe(false);
    expect(reportsAgree(notPlayed('a'), notPlayed('b'))).toBe(true);
    expect(reportsAgree(notPlayed('a'), score('b', 0, 0))).toBe(false);
    expect(reportsAgree(score('a', 0, 0), notPlayed('b'))).toBe(false);
    // Filas inconsistentes (sin marcador y sin notPlayed) nunca coinciden: no se cierra con null = null.
    const broken: ReportRow = { teamId: 'a', notPlayed: false, home: null, away: null };
    expect(reportsAgree(broken, { ...broken, teamId: 'b' })).toBe(false);
  });

  it('toReportView: forma exacta del contrato', () => {
    expect(toReportView(null)).toBeNull();
    expect(toReportView(undefined)).toBeNull();
    expect(toReportView(score('a', 3, 0))).toEqual({ home: 3, away: 0, notPlayed: false });
    expect(toReportView(notPlayed('a'))).toEqual({ notPlayed: true });
    expect(() => toReportView({ teamId: 'a', notPlayed: false, home: null, away: 1 })).toThrow(ApiError);
    expect(() => toReportView({ teamId: 'a', notPlayed: false, home: 1, away: null })).toThrow(ApiError);
  });

  it('canCancelMatch: un partido cerrado nunca se cancela', () => {
    const base = { status: 'confirmado', startAt: END };
    expect(canCancelMatch(base, 'owner', START)).toBe(true);
    expect(canCancelMatch({ ...base, closureStatus: null }, 'owner', START)).toBe(true);
    expect(canCancelMatch({ ...base, closureStatus: 'jugado' }, 'owner', START)).toBe(false);
    expect(canCancelMatch({ ...base, closureStatus: 'no_jugado' }, 'rivalCaptain', START)).toBe(false);
  });
});

describe('captainSeatOf: por qué lado firma el usuario', () => {
  const match = matchRow();

  it('capitán del proponente / del rival', () => {
    expect(captainSeatOf(match, [{ teamId: 'team-prop', role: 'capitan' }])).toEqual(PROP_SEAT);
    expect(captainSeatOf(match, [{ teamId: 'team-rival', role: 'capitan' }])).toEqual(RIVAL_SEAT);
  });

  it('jugador, ajeno o capitán de OTRO equipo → null', () => {
    expect(captainSeatOf(match, [{ teamId: 'team-prop', role: 'jugador' }])).toBeNull();
    expect(captainSeatOf(match, [])).toBeNull();
    expect(captainSeatOf(match, [{ teamId: 'otro', role: 'capitan' }])).toBeNull();
  });

  it('capitán de los DOS equipos → firma solo por el rival (no elige lado)', () => {
    expect(
      captainSeatOf(match, [
        { teamId: 'team-prop', role: 'capitan' },
        { teamId: 'team-rival', role: 'capitan' },
      ]),
    ).toEqual(RIVAL_SEAT);
  });

  it('capitán de un lado y jugador del otro → el lado que capitanea', () => {
    expect(
      captainSeatOf(match, [
        { teamId: 'team-prop', role: 'capitan' },
        { teamId: 'team-rival', role: 'jugador' },
      ]),
    ).toEqual(PROP_SEAT);
  });

  it('partido legado (sin lados) → null aunque sea capitán', () => {
    const legacy = matchRow({
      teams: [
        { matchId: 'm1', teamId: 'team-prop', side: null },
        { matchId: 'm1', teamId: 'team-rival', side: null },
      ],
    });
    expect(captainSeatOf(legacy, [{ teamId: 'team-prop', role: 'capitan' }])).toBeNull();
    expect(captainSeatOf(matchRow({ teams: undefined }), [{ teamId: 'team-prop', role: 'capitan' }])).toBeNull();
    const onlyProponent = matchRow({ teams: [{ matchId: 'm1', teamId: 'team-prop', side: 'proponente' }] });
    expect(captainSeatOf(onlyProponent, [{ teamId: 'team-prop', role: 'capitan' }])).toBeNull();
  });
});

describe('toClosureView: closure relativo a quien consulta', () => {
  it('null si no está confirmado, aún no termina o es legado', () => {
    for (const status of ['propuesto', 'rechazado', 'cancelado']) {
      expect(toClosureView(matchRow({ status }), PROP_SEAT, [], AFTER)).toBeNull();
    }
    expect(toClosureView(matchRow(), PROP_SEAT, [], BEFORE)).toBeNull();
    expect(toClosureView(matchRow({ teams: [] }), null, [], AFTER)).toBeNull();
    const onlyRival = matchRow({ teams: [{ matchId: 'm1', teamId: 'team-rival', side: 'rival' }] });
    expect(toClosureView(onlyRival, null, [], AFTER)).toBeNull();
  });

  it('PENDING: nadie reportó (también en el instante exacto de término)', () => {
    expect(toClosureView(matchRow(), PROP_SEAT, [], END)).toEqual({
      status: 'PENDING',
      myReport: null,
      rivalReport: null,
      result: null,
    });
  });

  it('WAITING_RIVAL / WAITING_ME según quién consulta', () => {
    const reports = [score('team-prop', 2, 1)];
    expect(toClosureView(matchRow(), PROP_SEAT, reports, AFTER)).toEqual({
      status: 'WAITING_RIVAL',
      myReport: { home: 2, away: 1, notPlayed: false },
      rivalReport: null,
      result: null,
    });
    expect(toClosureView(matchRow(), RIVAL_SEAT, reports, AFTER)).toEqual({
      status: 'WAITING_ME',
      myReport: null,
      rivalReport: { home: 2, away: 1, notPlayed: false },
      result: null,
    });
  });

  it('DISPUTED: dos reportes sin cierre; home/away NO se invierten según quién mira', () => {
    const reports = [score('team-prop', 2, 1), notPlayed('team-rival')];
    expect(toClosureView(matchRow(), PROP_SEAT, reports, AFTER)).toEqual({
      status: 'DISPUTED',
      myReport: { home: 2, away: 1, notPlayed: false },
      rivalReport: { notPlayed: true },
      result: null,
    });
    expect(toClosureView(matchRow(), RIVAL_SEAT, reports, AFTER)).toEqual({
      status: 'DISPUTED',
      myReport: { notPlayed: true },
      rivalReport: { home: 2, away: 1, notPlayed: false },
      result: null,
    });
  });

  it('PLAYED con marcador confirmado; NOT_PLAYED sin marcador', () => {
    const played = matchRow({ closureStatus: 'jugado', resultHome: 2, resultAway: 1, closedAt: AFTER });
    const reports = [score('team-prop', 2, 1), score('team-rival', 2, 1)];
    expect(toClosureView(played, RIVAL_SEAT, reports, AFTER)).toEqual({
      status: 'PLAYED',
      myReport: { home: 2, away: 1, notPlayed: false },
      rivalReport: { home: 2, away: 1, notPlayed: false },
      result: { home: 2, away: 1 },
    });
    const notPlayedMatch = matchRow({ closureStatus: 'no_jugado', closedAt: AFTER });
    expect(toClosureView(notPlayedMatch, PROP_SEAT, [notPlayed('team-prop'), notPlayed('team-rival')], AFTER)).toEqual({
      status: 'NOT_PLAYED',
      myReport: { notPlayed: true },
      rivalReport: { notPlayed: true },
      result: null,
    });
  });

  it('NO capitán: nunca ve reportes; PENDING hasta el cierre y después solo el resultado', () => {
    const disputed = [score('team-prop', 2, 1), score('team-rival', 0, 0)];
    expect(toClosureView(matchRow(), null, disputed, AFTER)).toEqual({
      status: 'PENDING',
      myReport: null,
      rivalReport: null,
      result: null,
    });
    const played = matchRow({ closureStatus: 'jugado', resultHome: 0, resultAway: 0 });
    expect(toClosureView(played, null, disputed, AFTER)).toEqual({
      status: 'PLAYED',
      myReport: null,
      rivalReport: null,
      result: { home: 0, away: 0 },
    });
    expect(toClosureView(matchRow({ closureStatus: 'no_jugado' }), null, [], AFTER)?.status).toBe('NOT_PLAYED');
  });

  it('buildClosureView: "jugado" sin marcador es inconsistencia (500), no un 0-0 inventado', () => {
    expect(() => buildClosureView({ closureStatus: 'jugado', resultHome: null, resultAway: 1 }, null, [])).toThrow(ApiError);
    expect(() => buildClosureView({ closureStatus: 'jugado', resultHome: 1 }, null, [])).toThrow(ApiError);
  });
});

describe('filtros y consultas', () => {
  const NOW = new Date('2029-10-21T00:00:00.000Z');

  it('validateListMatchesQuery: pendingResult "true" | "false"; otro valor → 400', () => {
    expect(validateListMatchesQuery({ pendingResult: 'true' }).value).toEqual({
      scope: 'all',
      status: null,
      limit: 20,
      offset: 0,
      pendingResult: true,
    });
    // "false" y ausente dan EXACTAMENTE el valor previo (sin la clave).
    expect(validateListMatchesQuery({ pendingResult: 'false' }).value).toEqual({ scope: 'all', status: null, limit: 20, offset: 0 });
    expect(validateListMatchesQuery({}).value).toEqual({ scope: 'all', status: null, limit: 20, offset: 0 });
    for (const bad of ['1', 'TRUE', 'yes', '']) {
      expect(validateListMatchesQuery({ pendingResult: bad })).toEqual({
        errors: [{ field: 'pendingResult', message: PENDING_RESULT_QUERY_ERROR }],
        value: null,
      });
    }
    expect(validateListMatchesQuery({ pendingResult: ['true', 'true'] }).value).toBeNull();
    expect(validateListMatchesQuery({ pendingResult: 'true', from: '2029-01-01T00:00:00Z' }).value).toMatchObject({
      pendingResult: true,
      from: new Date('2029-01-01T00:00:00Z'),
    });
  });

  it('buildListWhere: pendingResult = confirmado, sin cerrar, terminado y soy capitán de un equipo con lado', () => {
    const where = buildListWhere('u1', { scope: 'all', status: null, pendingResult: true }, NOW);
    expect(where.AND).toEqual([
      { OR: [{ ownerId: 'u1' }, { teams: { some: { team: { members: { some: { userId: 'u1' } } } } } }] },
      {
        status: 'confirmado',
        closureStatus: null,
        endAt: { lte: NOW },
        teams: {
          some: { side: { in: ['proponente', 'rival'] }, team: { members: { some: { userId: 'u1', role: 'capitan' } } } },
        },
      },
    ]);
    // Sin el flag el where es el de siempre.
    expect(buildListWhere('u1', { scope: 'sent', status: null, pendingResult: false }, NOW)).toEqual({ ownerId: 'u1' });
    expect(buildListWhere('u1', { scope: 'sent', status: null })).toEqual({ ownerId: 'u1' });
  });

  it('validateHeadToHeadQuery: teamA y teamB obligatorios, válidos y distintos', () => {
    expect(validateHeadToHeadQuery({ teamA: 'a1', teamB: 'b1' })).toEqual({ errors: [], value: { teamA: 'a1', teamB: 'b1' } });
    expect(validateHeadToHeadQuery({})).toEqual({
      errors: [
        { field: 'teamA', message: TEAM_A_QUERY_ERROR },
        { field: 'teamB', message: TEAM_B_QUERY_ERROR },
      ],
      value: null,
    });
    expect(validateHeadToHeadQuery({ teamA: 'a1', teamB: 'no válido!' }).errors).toEqual([
      { field: 'teamB', message: TEAM_B_QUERY_ERROR },
    ]);
    expect(validateHeadToHeadQuery({ teamA: 'a1', teamB: 'a1' })).toEqual({
      errors: [{ field: 'teamB', message: SAME_TEAMS_QUERY_ERROR }],
      value: null,
    });
    expect(validateHeadToHeadQuery({ teamA: 'a1', teamB: 'b1', extra: '1' }).value).toBeNull();
    expect(validateHeadToHeadQuery({ teamA: ['a1', 'a2'], teamB: 'b1' }).value).toBeNull();
  });

  it('headToHeadSql: los ids viajan como parámetros, nunca dentro del texto', () => {
    const sql = headToHeadSql("a'; DROP TABLE matches; --", 'b1');
    expect(sql.values).toEqual(['b1', "a'; DROP TABLE matches; --"]);
    expect(sql.sql).not.toContain('DROP');
    expect(sql.sql).toContain(`m."closureStatus" = 'jugado'`);
  });
});
