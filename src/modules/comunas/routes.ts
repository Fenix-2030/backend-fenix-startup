import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { listComunas } from './service';

/** El catálogo es fijo (solo cambia por migración): se puede cachear 1 hora. */
export const COMUNAS_CACHE_CONTROL = 'public, max-age=3600';

/**
 * Rutas del catálogo de comunas (SCRUM-45). Montadas en /api/comunas.
 * PÚBLICAS (sin requireAuth): el registro las necesita antes del login.
 */
export function comunasRouter(): Router {
  const router = Router();

  // GET /comunas → 200 { comunas: ComunaView[] } ordenadas por nombre (es)
  router.get('/', asyncHandler(async (_req: Request, res: Response) => {
    const comunas = await listComunas();
    res.setHeader('Cache-Control', COMUNAS_CACHE_CONTROL);
    res.status(200).json({ status: 'success', data: { comunas } });
  }));

  return router;
}
