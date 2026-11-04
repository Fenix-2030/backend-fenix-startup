import { Router, type Request, type Response } from 'express';
import { INVALID_SESSION_MESSAGE, requireAuth } from '../../middleware/requireAuth';
import { ApiError } from '../../utils/httpError';
import { asyncHandler } from '../../utils/asyncHandler';
import { parseIdParam } from '../../utils/validation';
import { TeamsService } from './service';
import {
  validateAddMember,
  validateChangeRole,
  validateCreateTeam,
  validateListTeamsQuery,
  validateRivalsQuery,
  validateUpdateTeam,
} from './validation';

const TEAM_INVALID_MESSAGE = 'Datos de equipo inválidos';
const MEMBERSHIP_INVALID_MESSAGE = 'Datos de membresía inválidos';
const INVALID_TEAM_ID_MESSAGE = 'El id del equipo es inválido';
const RIVALS_QUERY_INVALID_MESSAGE = 'Parámetros de búsqueda inválidos';

/** Los ids de equipo son cuids generados por Prisma; esto rechaza basura obvia. */
const TEAM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

export interface TeamsRouterOptions {
  jwtSecret: string;
}

/** requireAuth ya garantiza req.user; este helper es defensivo (fail-closed). */
function authenticatedUserId(req: Request): string {
  if (!req.user) {
    throw new ApiError(401, INVALID_SESSION_MESSAGE);
  }
  return req.user.userId;
}

function parseTeamId(raw: string): string {
  return parseIdParam(raw, TEAM_ID_PATTERN, INVALID_TEAM_ID_MESSAGE);
}

/**
 * Rutas de equipos y membresías (SCRUM-15). Montadas en /api/teams.
 * TODOS los endpoints requieren access token válido.
 * Envelope: los éxitos usan `{ status: 'success', data }` y los errores
 * `{ status: 'error', message, errors? }` — igual que el módulo auth.
 * (Desviación documentada vs. los shapes "crudos" del ticket: ver PR.)
 */
export function teamsRouter(options: TeamsRouterOptions): Router {
  const router = Router();
  const service = new TeamsService();

  router.use(requireAuth(options.jwtSecret));

  // 1. POST /teams — crear equipo (creador como capitán) → 201 TeamDetail
  router.post('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateCreateTeam(req.body);
    if (value === null) {
      throw new ApiError(400, TEAM_INVALID_MESSAGE, errors);
    }
    const detail = await service.create(value, authenticatedUserId(req));
    res.status(201).json({ status: 'success', data: detail });
  }));

  // 2. GET /teams?includeArchived=true|false — mis equipos → 200 { teams }
  router.get('/', asyncHandler(async (req: Request, res: Response) => {
    const { errors, value } = validateListTeamsQuery(req.query);
    if (value === null) {
      throw new ApiError(400, RIVALS_QUERY_INVALID_MESSAGE, errors);
    }
    const result = await service.listMine(authenticatedUserId(req), value.includeArchived);
    res.status(200).json({ status: 'success', data: result });
  }));

  // 3. GET /teams/:teamId — detalle (miembro) → 200 TeamDetail
  router.get('/:teamId', asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const detail = await service.getDetail(authenticatedUserId(req), teamId);
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 3b. GET /teams/:teamId/rivals?q=&limit=&offset= — rivales sugeridos por
  //     afinidad de comunas (solo capitán; SCRUM-46) → 200 { teams, total, limit, offset, teamHasComunas }
  router.get('/:teamId/rivals', asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const { errors, value } = validateRivalsQuery(req.query);
    if (value === null) {
      throw new ApiError(400, RIVALS_QUERY_INVALID_MESSAGE, errors);
    }
    const result = await service.searchRivals(authenticatedUserId(req), teamId, value);
    res.status(200).json({ status: 'success', data: result });
  }));

  // 4. PATCH /teams/:teamId — editar (solo capitán) → 200 TeamDetail
  router.patch('/:teamId', asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const { errors, value } = validateUpdateTeam(req.body);
    if (value === null) {
      throw new ApiError(400, TEAM_INVALID_MESSAGE, errors);
    }
    const detail = await service.update(authenticatedUserId(req), teamId, value);
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 5. DELETE /teams/:teamId — archivar (soft-delete, solo capitán) → 204. SCRUM-43: cancela sus
  //    partidos propuestos; 409 si tiene un confirmado futuro; 503 si la transacción expira.
  router.delete('/:teamId', asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    await service.archive(authenticatedUserId(req), teamId);
    res.status(204).end();
  }));

  // 6. POST /teams/:teamId/members — agregar miembro por email (solo capitán) → 201 MemberView
  router.post('/:teamId/members', asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const { errors, value } = validateAddMember(req.body);
    if (value === null) {
      throw new ApiError(400, MEMBERSHIP_INVALID_MESSAGE, errors);
    }
    const member = await service.addMember(authenticatedUserId(req), teamId, value.email);
    res.status(201).json({ status: 'success', data: member });
  }));

  // 7. PATCH /teams/:teamId/members/:userId — cambiar rol (solo capitán) → 200 TeamDetail
  router.patch('/:teamId/members/:userId', asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    const { errors, value } = validateChangeRole(req.body);
    if (value === null) {
      throw new ApiError(400, MEMBERSHIP_INVALID_MESSAGE, errors);
    }
    const detail = await service.changeRole(
      authenticatedUserId(req),
      teamId,
      req.params.userId,
      value.role,
    );
    res.status(200).json({ status: 'success', data: detail });
  }));

  // 8. DELETE /teams/:teamId/members/:userId — quitar miembro (solo capitán) → 204
  router.delete('/:teamId/members/:userId', asyncHandler(async (req: Request, res: Response) => {
    const teamId = parseTeamId(req.params.teamId);
    await service.removeMember(authenticatedUserId(req), teamId, req.params.userId);
    res.status(204).end();
  }));

  return router;
}
