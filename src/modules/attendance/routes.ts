import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../../middleware/requireAuth';
import { asyncHandler } from '../../utils/asyncHandler';
import { ApiError } from '../../utils/httpError';
import { parseIdParam } from '../../utils/validation';
import { ID_PATTERN } from '../matches/validation';
import { authenticatedUserId, createUserRateLimiter } from '../../utils/rateLimit';
import { AttendanceService } from './service';
import { validateAttendanceQuery, validateSaveAttendance } from './validation';

const INVALID_MATCH_ID_MESSAGE = 'El id del partido es inválido';
const ATTENDANCE_QUERY_INVALID_MESSAGE = 'Parámetros de asistencia inválidos';
const ATTENDANCE_INVALID_MESSAGE = 'Datos de asistencia inválidos';

/** Lecturas por usuario y minuto. */
export const ATTENDANCE_READ_RATE_LIMIT = 120;
/** Guardar la asistencia, por usuario y minuto. */
export const ATTENDANCE_WRITE_RATE_LIMIT = 30;

export interface AttendanceRouterOptions {
  jwtSecret: string;
}

/**
 * Asistencia al partido (SCRUM-228; CONTRATO de gestión deportiva §5).
 * Montado en /api/matches ANTES de `matchesRouter`, igual que la convocatoria:
 * solo atiende `/:matchId/attendance`; lo demás sigue de largo.
 * Las dos rutas requieren access token (Bearer): sin cookie de sesión, no aplica
 * CSRF por cookie. Rate limit por usuario (store en memoria del proceso, como el
 * Muro). Envelope `{ status: 'success', data }`; los códigos del contrato van en
 * `errors[0].code`.
 */
export function attendanceRouter(options: AttendanceRouterOptions): Router {
  const router = Router();
  const service = new AttendanceService();
  const auth = requireAuth(options.jwtSecret);
  const readLimiter = createUserRateLimiter(ATTENDANCE_READ_RATE_LIMIT);
  const writeLimiter = createUserRateLimiter(ATTENDANCE_WRITE_RATE_LIMIT);

  const parseMatchId = (raw: string): string => parseIdParam(raw, ID_PATTERN, INVALID_MATCH_ID_MESSAGE);

  // GET /api/matches/:matchId/attendance?teamId= → 200 Attendance (la de MI equipo)
  router.get('/:matchId/attendance', auth, readLimiter, asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const { errors, value } = validateAttendanceQuery(req.query);
    if (value === null) {
      throw new ApiError(400, ATTENDANCE_QUERY_INVALID_MESSAGE, errors);
    }
    const attendance = await service.get(authenticatedUserId(req), matchId, value.teamId);
    res.status(200).json({ status: 'success', data: attendance });
  }));

  // PUT /api/matches/:matchId/attendance { players: [{ userId, attended }], teamId? } → 200 Attendance (capitán)
  router.put('/:matchId/attendance', auth, writeLimiter, asyncHandler(async (req: Request, res: Response) => {
    const matchId = parseMatchId(req.params.matchId);
    const { errors, value } = validateSaveAttendance(req.body);
    if (value === null) {
      throw new ApiError(400, ATTENDANCE_INVALID_MESSAGE, errors);
    }
    const attendance = await service.save(authenticatedUserId(req), matchId, value);
    res.status(200).json({ status: 'success', data: attendance });
  }));

  return router;
}
