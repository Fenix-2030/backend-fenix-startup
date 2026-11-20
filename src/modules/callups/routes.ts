import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../../middleware/requireAuth';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/httpError';
import { parseIdParam } from '../../utils/validation';
import { ID_PATTERN } from '../matches/validation';
import { authenticatedUserId, createUserRateLimiter } from '../../utils/rateLimit';
import { CallupsService } from './service';
import { validateCallupQuery, validateCallupResponse, validateSaveCallup } from './validation';

const INVALID_MATCH_ID_MESSAGE = 'El id del partido es inválido';
const CALLUP_QUERY_INVALID_MESSAGE = 'Parámetros de convocatoria inválidos';
const CALLUP_INVALID_MESSAGE = 'Datos de convocatoria inválidos';
const RESPONSE_INVALID_MESSAGE = 'Respuesta de convocatoria inválida';

/** Lecturas por usuario y minuto (la pantalla la consulta al abrir y al volver). */
export const CALLUP_READ_RATE_LIMIT = 120;
/** Guardar y responder, por usuario y minuto. */
export const CALLUP_WRITE_RATE_LIMIT = 30;

export interface CallupsRouterOptions {
  jwtSecret: string;
}

/**
 * Convocatoria del partido (SCRUM-226; CONTRATO de gestión deportiva §4).
 * Montado en /api/matches ANTES de `matchesRouter` (como el enlace de invitación
 * en /api/teams): solo atiende `/:matchId/callup…`; lo demás sigue de largo.
 * Las tres rutas requieren access token (Bearer): sin cookie de sesión, no
 * aplica CSRF por cookie. Rate limit por usuario (store en memoria del proceso,
 * como el Muro). Envelope `{ status: 'success', data }`; los códigos del
 * contrato van en `errors[0].code`.
 */
export function callupsRouter(options: CallupsRouterOptions): Router {
  const router = Router();
  const service = new CallupsService();
  const auth = requireAuth(options.jwtSecret);
  const readLimiter = createUserRateLimiter(CALLUP_READ_RATE_LIMIT);
  const writeLimiter = createUserRateLimiter(CALLUP_WRITE_RATE_LIMIT);

  const parseMatchId = (raw: string): string => parseIdParam(raw, ID_PATTERN, INVALID_MATCH_ID_MESSAGE);

  // GET /api/matches/:matchId/callup?teamId= → 200 Callup (la de MI equipo)
  router.get('/:matchId/callup', auth, readLimiter, asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const { errors, value } = validateCallupQuery(req.query);
    if (value === null) {
      throw new ApiError(400, CALLUP_QUERY_INVALID_MESSAGE, errors);
    }
    const callup = await service.get(authenticatedUserId(req), matchId, value.teamId);
    res.status(200).json({ status: 'success', data: callup });
  }));

  // PUT /api/matches/:matchId/callup { players: [{ userId, role }], teamId? } → 200 Callup (capitán)
  router.put('/:matchId/callup', auth, writeLimiter, asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const { errors, value } = validateSaveCallup(req.body);
    if (value === null) {
      throw new ApiError(400, CALLUP_INVALID_MESSAGE, errors);
    }
    const callup = await service.save(authenticatedUserId(req), matchId, value);
    res.status(200).json({ status: 'success', data: callup });
  }));

  // POST /api/matches/:matchId/callup/response { response, teamId? } → 200 Callup (jugador convocado)
  router.post('/:matchId/callup/response', auth, writeLimiter, asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const { errors, value } = validateCallupResponse(req.body);
    if (value === null) {
      throw new ApiError(400, RESPONSE_INVALID_MESSAGE, errors);
    }
    const callup = await service.respond(authenticatedUserId(req), matchId, value);
    res.status(200).json({ status: 'success', data: callup });
  }));

  return router;
}
