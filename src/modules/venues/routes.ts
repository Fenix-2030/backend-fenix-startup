import { Router, type Request, type Response } from 'express';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { ApiError } from '../../utils/httpError';
import { asyncHandler } from '../../utils/asyncHandler';
import { clock } from '../../utils/clock';
import { parseIdParam } from '../../utils/validation';
import { VenuesService } from './service';
import {
  QUERY_INVALID_MESSAGE,
  VENUE_INVALID_MESSAGE,
  validateCreateVenue,
  validateListVenuesQuery,
  validateOccupancyQuery,
  validateUpdateVenue,
} from './validation';

const INVALID_VENUE_ID_MESSAGE = 'El id de la cancha es inválido';

/** Los ids de cancha son cuids generados por Prisma; esto rechaza basura obvia. */
const VENUE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export interface VenuesRouterOptions {
  jwtSecret: string;
}

/** requireAuth ya garantiza req.user; este helper es defensivo (fail-closed). */
function authenticatedUserId(req: Request): string {
  if (!req.user) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return req.user.userId;
}

function parseVenueId(raw: string): string {
  return parseIdParam(raw, VENUE_ID_PATTERN, INVALID_VENUE_ID_MESSAGE);
}

/**
 * Rutas de canchas (SCRUM-16). Montadas en /api/venues.
 * TODOS los endpoints requieren access token válido.
 * Envelope: éxitos `{ status: 'success', data }` y errores
 * `{ status: 'error', message, errors? }` — igual que auth y teams.
 */
export function venuesRouter(options: VenuesRouterOptions): Router {
  const router = Router();
  const service = new VenuesService();

  router.use(requireAuth(options.jwtSecret));

  // 1. POST /venues — crear cancha (creador = owner) → 201 VenueDetail
  router.post('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateCreateVenue(req.body);
    if (value === null) {
      throw new ApiError(400, VENUE_INVALID_MESSAGE, errors);
    }
    const detail = await service.create(value, authenticatedUserId(req));
    res.status(201).json({ status: 'success', data: detail });
  }));

  // 2. GET /venues?city&sport&comunaId&forTeamId&includeArchived&limit&offset
  //    — listado paginado → 200 { venues, total, limit, offset }. Con forTeamId
  //    (SCRUM-47) cada cancha suma `inTeamComunas` y van primero las de sus comunas.
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateListVenuesQuery(req.query as unknown as Record<string, unknown>);
    if (value === null) {
      throw new ApiError(400, QUERY_INVALID_MESSAGE, errors);
    }
    const result = await service.list(value, authenticatedUserId(req));
    res.status(200).json({ status: 'success', data: result });
  }));

  // 3. GET /venues/:venueId — detalle (archivada solo para el owner) → 200 VenueDetail
  router.get('/:venueId', asyncHandler(async (req: Request, res: Response) => {
    const venueId = parseVenueId(req.params.venueId);
    const detail = await service.getDetail(authenticatedUserId(req), venueId);
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 3b. GET /venues/:venueId/occupancy?from&days (SCRUM-24) — bloques
  //     confirmados de la cancha en la ventana, sin PII → 200 VenueOccupancy
  router.get('/:venueId/occupancy', asyncHandler(async (req: Request, res: Response) => {
    const venueId = parseVenueId(req.params.venueId);
    const { errors, value } = validateOccupancyQuery(req.query, clock.now());
    if (value === null) {
      throw new ApiError(400, QUERY_INVALID_MESSAGE, errors);
    }
    const occupancy = await service.getOccupancy(authenticatedUserId(req), venueId, value);
    res.status(200).json({ status: 'success', data: occupancy });
  }));

  // 4. PATCH /venues/:venueId — editar (solo owner) → 200 VenueDetail
  router.patch('/:venueId', asyncHandler(async (req: Request, res: Response) => {
    const venueId = parseVenueId(req.params.venueId);
    const { errors, value } = validateUpdateVenue(req.body);
    if (value === null) {
      throw new ApiError(400, VENUE_INVALID_MESSAGE, errors);
    }
    const detail = await service.update(authenticatedUserId(req), venueId, value);
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 5. DELETE /venues/:venueId — archivar (soft-delete idempotente, solo owner) → 204
  router.delete('/:venueId', asyncHandler(async (req: Request, res: Response) => {
    const venueId = parseVenueId(req.params.venueId);
    await service.archive(authenticatedUserId(req), venueId);
    res.status(204).end();
  }));

  return router;
}
