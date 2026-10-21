import { Router, type Request, type Response } from 'express';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { ApiError } from '../../utils/httpError';
import { asyncHandler } from '../../utils/asyncHandler';
import { MatchesService } from './service';
import {
  validateCreateMatch,
  validateListMatchesQuery,
  validateUpdateMatch,
} from './validation';

const MATCH_INVALID_MESSAGE = 'Datos de partido inválidos';
const QUERY_INVALID_MESSAGE = 'Parámetros de búsqueda inválidos';
const INVALID_MATCH_ID_MESSAGE = 'El id del partido es inválido';

/** Los ids de partido son cuids generados por Prisma; esto rechaza basura obvia. */
const MATCH_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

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
  if (!MATCH_ID_PATTERN.test(raw)) {
    throw new ApiError(400, INVALID_MATCH_ID_MESSAGE);
  }
  return raw;
}

/**
 * Rutas de partidos (SCRUM-17, match-path). Montadas en /api/matches.
 * TODOS los endpoints requieren access token válido.
 * Envelope: éxitos `{ status: 'success', data }` y errores
 * `{ status: 'error', message, errors? }` — igual que auth, teams y venues.
 */
export function matchesRouter(options: MatchesRouterOptions): Router {
  const router = Router();
  const service = new MatchesService();

  router.use(requireAuth(options.jwtSecret));

  // 1. POST /matches — crear partido (owner = creador, status propuesto) → 201 MatchDetail
  router.post('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateCreateMatch(req.body);
    if (value === null) {
      throw new ApiError(400, MATCH_INVALID_MESSAGE, errors);
    }
    const detail = await service.create(value, authenticatedUserId(req));
    res.status(201).json({ status: 'success', data: detail });
  }));

  // 2. GET /matches?status= — mis partidos (owner o miembro), startAt asc → 200 { matches }
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateListMatchesQuery(req.query as unknown as Record<string, unknown>);
    if (value === null) {
      throw new ApiError(400, QUERY_INVALID_MESSAGE, errors);
    }
    const result = await service.listMine(authenticatedUserId(req), value);
    res.status(200).json({ status: 'success', data: result });
  }));

  // 3. GET /matches/:matchId — detalle (solo participantes) → 200 MatchDetail
  router.get('/:matchId', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const detail = await service.getDetail(authenticatedUserId(req), matchId);
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 4. PATCH /matches/:matchId — editar/confirmar (solo owner, solo propuesto) → 200 MatchDetail
  router.patch('/:matchId', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const { errors, value } = validateUpdateMatch(req.body);
    if (value === null) {
      throw new ApiError(400, MATCH_INVALID_MESSAGE, errors);
    }
    const detail = await service.update(authenticatedUserId(req), matchId, value);
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 5. DELETE /matches/:matchId — cancelar (soft, idempotente, solo owner) → 204
  router.delete('/:matchId', asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    await service.cancel(authenticatedUserId(req), matchId);
    res.status(204).end();
  }));

  return router;
}
