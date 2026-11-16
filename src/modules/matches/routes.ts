import { Router, type Request, type Response } from 'express';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { ApiError } from '../../utils/httpError';
import { asyncHandler } from '../../utils/asyncHandler';
import { clock } from '../../utils/clock';
import { MatchesService } from './service';
import { RESULT_INVALID_MESSAGE, validateResultReport } from './closure';
import { ID_PATTERN, validateCreateMatch, validateHeadToHeadQuery, validateListMatchesQuery } from './validation';

const MATCH_INVALID_MESSAGE = 'Datos de partido inválidos';
const QUERY_INVALID_MESSAGE = 'Parámetros de búsqueda inválidos';
const INVALID_MATCH_ID_MESSAGE = 'El id del partido es inválido';

export interface MatchesRouterOptions {
  jwtSecret: string;
}

/** requireAuth ya garantiza req.user; este helper es defensivo (fail-closed). */
function authenticatedUserId(req: Request): string {
  if (!req.user) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return req.user.userId;
}

function parseMatchId(raw: string): string {
  if (!ID_PATTERN.test(raw)) {
    throw new ApiError(400, INVALID_MATCH_ID_MESSAGE);
  }
  return raw;
}

/**
 * Rutas de partidos (SCRUM-17 + SCRUM-39, match-path). Montadas en /api/matches.
 * TODOS los endpoints requieren access token válido. SCRUM-39 elimina
 * `PATCH /:matchId` (no se edita un partido propuesto: se cancela y se vuelve
 * a proponer) → responde el 404 genérico de rutas inexistentes.
 * Envelope: éxitos `{ status: 'success', data }` y errores
 * `{ status: 'error', message, errors? }` — igual que auth, teams y venues.
 */
export function matchesRouter(options: MatchesRouterOptions): Router {
  const router = Router();
  const service = new MatchesService();

  router.use(requireAuth(options.jwtSecret));

  // 1. POST /matches — proponer partido (capitán del proponente → rival) → 201 MatchDetail
  router.post('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateCreateMatch(req.body, clock.now());
    if (value === null) {
      throw new ApiError(400, MATCH_INVALID_MESSAGE, errors);
    }
    const detail = await service.create(value, authenticatedUserId(req));
    res.status(201).json({ status: 'success', data: detail });
  }));

  // 2. GET /matches?scope=&status=&limit=&offset= — listado/bandeja paginado → 200 { matches, total, limit, offset }
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateListMatchesQuery(req.query as unknown as Record<string, unknown>);
    if (value === null) {
      throw new ApiError(400, QUERY_INVALID_MESSAGE, errors);
    }
    const result = await service.listMine(authenticatedUserId(req), value);
    res.status(200).json({ status: 'success', data: result });
  }));

  // 2b. GET /matches/head-to-head?teamA=&teamB= — historial cara a cara (SCRUM-197) →
  //     200 { teamAWins, teamBWins, draws, played }. Va ANTES de /:matchId: si no,
  //     "head-to-head" se leería como un id de partido.
  router.get('/head-to-head', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateHeadToHeadQuery(req.query as unknown as Record<string, unknown>);
    if (value === null) {
      throw new ApiError(400, QUERY_INVALID_MESSAGE, errors);
    }
    const result = await service.headToHead(authenticatedUserId(req), value);
    res.status(200).json({ status: 'success', data: result });
  }));

  // 3. GET /matches/:matchId — detalle (solo participantes) → 200 MatchDetail
  router.get('/:matchId', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const detail = await service.getDetail(authenticatedUserId(req), matchId);
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 4. POST /matches/:matchId/accept — capitán rival: propuesto → confirmado → 200 MatchDetail
  router.post('/:matchId/accept', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const detail = await service.respond(authenticatedUserId(req), matchId, 'accept');
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 5. POST /matches/:matchId/reject — capitán rival: propuesto → rechazado → 200 MatchDetail
  router.post('/:matchId/reject', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const detail = await service.respond(authenticatedUserId(req), matchId, 'reject');
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 6. DELETE /matches/:matchId — cancelar (soft, idempotente; owner desde propuesto|confirmado,
  //    capitán rival desde confirmado; nadie desde la hora de inicio — SCRUM-19) → 204
  router.delete('/:matchId', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    await service.cancel(authenticatedUserId(req), matchId);
    res.status(204).end();
  }));

  // 7. PUT /matches/:matchId/result — cargar o corregir MI reporte del resultado
  //    (capitán de uno de los dos equipos, partido confirmado y terminado; SCRUM-197)
  //    → 200 { closure }. Idempotente: repetir el mismo reporte no cambia nada.
  router.put('/:matchId/result', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const { errors, value } = validateResultReport(req.body);
    if (value === null) {
      throw new ApiError(400, RESULT_INVALID_MESSAGE, errors);
    }
    const result = await service.reportResult(authenticatedUserId(req), matchId, value);
    res.status(200).json({ status: 'success', data: result });
  }));

  return router;
}
