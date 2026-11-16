import { ApiError, type FieldError } from '../../utils/httpError';
import { findTeamBySide, type MatchRow, type ViewerMembershipRow } from './serialization';
import type { MatchSide, ValidationResult } from './validation';

/**
 * Cierre del partido (SCRUM-197, épica SCRUM-192, match-path). Lógica PURA:
 * validación del reporte, reglas de quién reporta y serialización de `closure`.
 * Las escrituras (locks + escritura condicional) viven en `service.ts`.
 *
 * Contrato (sección 3 de CONTRATO.md de SCRUM-192):
 *   Report  = { home, away, notPlayed: false } | { notPlayed: true }
 *   Closure = { status, myReport, rivalReport, result }
 *   status: PENDING | WAITING_RIVAL | WAITING_ME | DISPUTED | PLAYED | NOT_PLAYED
 *
 * MAPEO home/away (fijo, por el `side` PERSISTIDO en match_teams):
 *   home = goles del equipo side 'proponente' (el que propuso el partido)
 *   away = goles del equipo side 'rival'
 * No depende de quién consulta ni de quién reporta: los dos capitanes cargan el
 * marcador en el MISMO orden, y por eso dos reportes iguales campo a campo
 * significan que están de acuerdo.
 *
 * Modelo de estados (aditivo; `matches.status` NO cambia, sigue 'confirmado'):
 *   matches.closureStatus NULL        → sin cerrar. El estado visible sale de los
 *                                       reportes: ninguno (PENDING), uno
 *                                       (WAITING_*), dos distintos (DISPUTED).
 *   matches.closureStatus 'jugado'    → PLAYED, con resultHome / resultAway.
 *   matches.closureStatus 'no_jugado' → NOT_PLAYED.
 * "En disputa" NO se persiste: es "hay dos reportes y el partido no está
 * cerrado". Así no existe un estado guardado que pueda quedar viejo o revivir.
 * Los cerrados son terminales: el servicio no vuelve a escribir sobre ellos.
 */
export type ClosureToken = 'jugado' | 'no_jugado';

export type ClosureViewStatus = 'PENDING' | 'WAITING_RIVAL' | 'WAITING_ME' | 'DISPUTED' | 'PLAYED' | 'NOT_PLAYED';

export type ReportInput = { notPlayed: true } | { notPlayed: false; home: number; away: number };

export type ReportView = { home: number; away: number; notPlayed: false } | { notPlayed: true };

export interface ClosureResultView {
  home: number;
  away: number;
}

export interface ClosureView {
  status: ClosureViewStatus;
  myReport: ReportView | null;
  rivalReport: ReportView | null;
  result: ClosureResultView | null;
}

/** Fila de match_result_reports (subset que usa la lógica de cierre). */
export interface ReportRow {
  teamId: string;
  notPlayed: boolean;
  home: number | null;
  away: number | null;
  reportedById?: string | null;
}

export const MIN_SCORE = 0;
export const MAX_SCORE = 99;

/** Códigos de error del contrato (van en `errors[].code`, como OFFENSIVE_CONTENT en el muro). */
export const MATCH_NOT_CONFIRMED_CODE = 'MATCH_NOT_CONFIRMED';
export const MATCH_NOT_FINISHED_CODE = 'MATCH_NOT_FINISHED';
export const MATCH_ALREADY_CLOSED_CODE = 'MATCH_ALREADY_CLOSED';
/** Fuera del contrato (aditivo): la misma persona no firma los dos reportes. */
export const SAME_REPORTER_CODE = 'SAME_REPORTER';

export const MATCH_NOT_CONFIRMED_MESSAGE = 'Solo se carga el resultado de un partido confirmado';
export const MATCH_NOT_FINISHED_MESSAGE = 'El partido todavía no termina';
export const MATCH_ALREADY_CLOSED_MESSAGE = 'El partido ya está cerrado';
export const NOT_MATCH_CAPTAIN_MESSAGE = 'Solo los capitanes de los dos equipos pueden cargar el resultado';
export const SAME_REPORTER_MESSAGE =
  'Ya cargaste el resultado por el otro equipo; el marcador lo confirma otro capitán';

export const RESULT_INVALID_MESSAGE = 'Resultado inválido';
export const RESULT_BODY_ERROR = 'Envía { home, away } o { notPlayed: true }';
export const SCORE_ERROR = `El marcador debe ser un número entero entre ${MIN_SCORE} y ${MAX_SCORE}`;
export const NOT_PLAYED_ERROR = 'notPlayed debe ser true o false';
export const NOT_PLAYED_WITH_SCORE_ERROR = 'Si el partido no se jugó, no envíes marcador';
export const UNKNOWN_RESULT_FIELD_ERROR = 'Campo no reconocido';

const RESULT_BODY_FIELDS: readonly string[] = ['home', 'away', 'notPlayed'];
/** Tope de errores de campos desconocidos (acota la respuesta ante un body enorme). */
const MAX_UNKNOWN_FIELD_ERRORS = 10;
const FIELD_MAX_LENGTH = 64;

function isScore(raw: unknown): raw is number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= MIN_SCORE && raw <= MAX_SCORE;
}

/**
 * Body de PUT /matches/:id/result. Estricto (§4.2.2, rechaza lo desconocido):
 * - objeto plano (ni array ni null) y solo con las claves home, away, notPlayed;
 * - `{ notPlayed: true }` sin marcador, o `{ home, away }` (con `notPlayed:
 *   false` opcional) donde ambos son NÚMEROS enteros 0–99: no se aceptan textos
 *   ("3"), decimales, negativos, NaN ni null.
 */
export function validateResultReport(body: unknown): ValidationResult<ReportInput> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { errors: [{ field: 'body', message: RESULT_BODY_ERROR }], value: null };
  }
  const record = body as Record<string, unknown>;
  const errors: FieldError[] = [];
  for (const key of Object.keys(record)) {
    if (!RESULT_BODY_FIELDS.includes(key) && errors.length < MAX_UNKNOWN_FIELD_ERRORS) {
      errors.push({ field: key.slice(0, FIELD_MAX_LENGTH), message: UNKNOWN_RESULT_FIELD_ERROR });
    }
  }
  const { home, away, notPlayed } = record;
  if (notPlayed !== undefined && typeof notPlayed !== 'boolean') {
    errors.push({ field: 'notPlayed', message: NOT_PLAYED_ERROR });
  }
  if (notPlayed === true) {
    if (home !== undefined || away !== undefined) {
      errors.push({ field: 'notPlayed', message: NOT_PLAYED_WITH_SCORE_ERROR });
    }
    return errors.length > 0 ? { errors, value: null } : { errors: [], value: { notPlayed: true } };
  }
  if (!isScore(home)) {
    errors.push({ field: 'home', message: SCORE_ERROR });
  }
  if (!isScore(away)) {
    errors.push({ field: 'away', message: SCORE_ERROR });
  }
  if (errors.length > 0) {
    return { errors, value: null };
  }
  // Sin errores ⇒ ambos pasaron isScore. `+ 0` normaliza -0 (entero válido para JS) a 0.
  return { errors: [], value: { notPlayed: false, home: (home as number) + 0, away: (away as number) + 0 } };
}

/**
 * "La hora de término ya pasó": `endAt <= now` (inclusive, espejo de
 * `isMatchResponseExpired` para el inicio). Instantes absolutos: no depende de
 * la zona horaria ni del cambio de hora de America/Santiago.
 */
export function isMatchFinished(endAt: Date, now: Date): boolean {
  return endAt.getTime() <= now.getTime();
}

/** ¿El partido ya tiene cierre? Cualquier token no nulo cuenta como cerrado (fail-closed). */
export function isMatchClosed(match: Pick<MatchRow, 'closureStatus'>): boolean {
  return match.closureStatus !== null && match.closureStatus !== undefined;
}

/** Asiento del capitán en el partido: por qué lado firma, su equipo y el otro. */
export interface CaptainSeat {
  side: MatchSide;
  myTeamId: string;
  rivalTeamId: string;
}

/**
 * Lado por el que el usuario reporta: el del equipo del que es CAPITÁN ACTUAL,
 * identificado por el `side` persistido. `null` = no es capitán de ninguno de
 * los dos (o el partido es legado, sin lados). Si capitanea los dos equipos
 * actúa SOLO por el rival (misma convención que `viewer.myTeamSide`): una
 * persona nunca elige por cuál lado firmar.
 */
export function captainSeatOf(match: MatchRow, memberships: ViewerMembershipRow[]): CaptainSeat | null {
  const proponent = findTeamBySide(match, 'proponente');
  const rival = findTeamBySide(match, 'rival');
  if (!proponent || !rival) {
    return null;
  }
  const captainOf = (teamId: string): boolean =>
    memberships.some((m) => m.teamId === teamId && m.role === 'capitan');
  if (captainOf(rival.teamId)) {
    return { side: 'rival', myTeamId: rival.teamId, rivalTeamId: proponent.teamId };
  }
  if (captainOf(proponent.teamId)) {
    return { side: 'proponente', myTeamId: proponent.teamId, rivalTeamId: rival.teamId };
  }
  return null;
}

/**
 * Por qué NO se puede cargar un resultado, en el orden del contrato:
 * 409 MATCH_NOT_CONFIRMED → 409 MATCH_ALREADY_CLOSED → 409 MATCH_NOT_FINISHED.
 * `null` = se puede. La usan el pre-chequeo y el re-chequeo bajo lock.
 */
export function reportBlockedReason(
  match: Pick<MatchRow, 'status' | 'endAt' | 'closureStatus'>,
  now: Date,
): ApiError | null {
  if (match.status !== 'confirmado') {
    return closureError(MATCH_NOT_CONFIRMED_CODE, MATCH_NOT_CONFIRMED_MESSAGE);
  }
  if (isMatchClosed(match)) {
    return closureError(MATCH_ALREADY_CLOSED_CODE, MATCH_ALREADY_CLOSED_MESSAGE);
  }
  if (!isMatchFinished(match.endAt, now)) {
    return closureError(MATCH_NOT_FINISHED_CODE, MATCH_NOT_FINISHED_MESSAGE);
  }
  return null;
}

/** 409 con el código del contrato en `errors[0].code`. */
export function closureError(code: string, message: string): ApiError {
  return new ApiError(409, message, [{ field: 'match', code, message }]);
}

/** Dos reportes coinciden: ambos "no se jugó", o el mismo marcador campo a campo. */
export function reportsAgree(a: ReportRow, b: ReportRow): boolean {
  if (a.notPlayed || b.notPlayed) {
    return a.notPlayed && b.notPlayed;
  }
  return a.home !== null && a.away !== null && a.home === b.home && a.away === b.away;
}

export function toReportView(row: ReportRow | null | undefined): ReportView | null {
  if (!row) {
    return null;
  }
  if (row.notPlayed) {
    return { notPlayed: true };
  }
  if (row.home === null || row.away === null) {
    // El CHECK match_result_reports_shape_check lo impide; defensivo.
    throw new ApiError(500, 'Inconsistencia de datos: reporte sin marcador');
  }
  return { home: row.home, away: row.away, notPlayed: false };
}

/**
 * `closure` de GET /matches/:id, RELATIVO a quien consulta.
 * - `null` si el partido no está confirmado, aún no termina o es legado.
 * - `seat` = asiento de capitán de quien consulta (`captainSeatOf`) o `null`.
 */
export function toClosureView(
  match: MatchRow,
  seat: CaptainSeat | null,
  reports: ReportRow[],
  now: Date,
): ClosureView | null {
  const sided = findTeamBySide(match, 'proponente') !== undefined && findTeamBySide(match, 'rival') !== undefined;
  if (match.status !== 'confirmado' || !isMatchFinished(match.endAt, now) || !sided) {
    return null;
  }
  return buildClosureView(match, seat, reports);
}

/**
 * Arma el `closure` de un partido que YA admite cierre (confirmado, terminado,
 * con lados): quien llama garantiza esas condiciones. La usan `toClosureView`
 * y el servicio tras escribir, con el estado leído bajo lock.
 *   Capitán (`seat` no nulo): ve su reporte y el del rival (solo si existe).
 *   NO capitán (jugador, o dueño que ya no capitanea): NUNCA ve reportes; ve
 *   PENDING mientras no haya cierre (tampoco se le dice si hay disputa) y, con
 *   cierre, PLAYED + marcador confirmado o NOT_PLAYED.
 * `reports` solo se usa si `seat` no es null.
 */
export function buildClosureView(
  match: Pick<MatchRow, 'closureStatus' | 'resultHome' | 'resultAway'>,
  seat: Pick<CaptainSeat, 'myTeamId' | 'rivalTeamId'> | null,
  reports: ReportRow[],
): ClosureView {
  const myReport = seat ? toReportView(reports.find((r) => r.teamId === seat.myTeamId)) : null;
  const rivalReport = seat ? toReportView(reports.find((r) => r.teamId === seat.rivalTeamId)) : null;
  if (isMatchClosed(match)) {
    if (match.closureStatus !== 'jugado') {
      return { status: 'NOT_PLAYED', myReport, rivalReport, result: null };
    }
    if (typeof match.resultHome !== 'number' || typeof match.resultAway !== 'number') {
      // El CHECK matches_closure_check lo impide; defensivo.
      throw new ApiError(500, 'Inconsistencia de datos: partido jugado sin marcador');
    }
    return { status: 'PLAYED', myReport, rivalReport, result: { home: match.resultHome, away: match.resultAway } };
  }
  let status: ClosureViewStatus = 'PENDING';
  if (myReport && rivalReport) {
    status = 'DISPUTED';
  } else if (myReport) {
    status = 'WAITING_RIVAL';
  } else if (rivalReport) {
    status = 'WAITING_ME';
  }
  return { status, myReport, rivalReport, result: null };
}
