import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { ApiError } from '../utils/httpError';

export const ORIGIN_NOT_ALLOWED_MESSAGE = 'Origen no permitido';

/** Métodos que cambian estado: los únicos expuestos a CSRF (GET/HEAD/OPTIONS no se validan). */
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/**
 * Deriva el origin (scheme://host[:port]) de un Referer. Devuelve null si no
 * es una URL absoluta http(s) parseable (fail-closed: quien llama responde 403).
 */
function refererOrigin(referer: string): string | null {
  let url: URL;
  try {
    url = new URL(referer);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null;
  }
  return url.origin;
}

/**
 * Hardening CSRF (SCRUM-25): en requests que cambian estado exige que el
 * `Origin` (o, en su defecto, el origin del `Referer`) coincida EXACTAMENTE
 * (scheme + host + puerto, comparación de strings como hace `cors`) con uno de
 * los orígenes permitidos — la misma allowlist que CORS (`CORS_ORIGINS`).
 *
 * - `Origin` presente → debe estar en la allowlist; `Origin: null` (sandbox,
 *   redirects cross-origin, file://) NO está permitido.
 * - Sin `Origin` pero con `Referer` → se compara el origin del Referer; URL
 *   inválida o no permitida → 403.
 * - Sin ninguno de los dos → se permite, SALVO en `strictPaths`. Los
 *   navegadores modernos SIEMPRE envían `Origin` en un POST/PUT/PATCH/DELETE
 *   cross-site (fetch, XHR y formularios), así que un request sin ambas
 *   cabeceras no proviene de un ataque CSRF vía navegador moderno: son
 *   clientes no-browser (curl, apps nativas, tests).
 * - `strictPaths` (review de seguridad SCRUM-25, O1): rutas que usan la cookie
 *   y aceptan un POST sin body (`/refresh`, `/logout`). Ahí la ausencia de
 *   ambas cabeceras también es 403 (fail-closed), para cubrir navegadores
 *   viejos o extensiones/proxies que las quitan. El FE siempre envía Origin
 *   (fetch cross-origin o POST same-origin).
 *
 * Debe montarse ANTES de body parsers, cookie-parser y rate limiters para que
 * un request rechazado no tenga efectos secundarios (sin Set-Cookie, sin
 * acceso a DB, sin consumir cuota del limiter). El preflight CORS (OPTIONS)
 * no se toca: el método no cambia estado y además `cors` lo responde antes.
 *
 * Reutilizable: aplicarlo sólo a routers que autentican con cookies. Las APIs
 * con `Authorization: Bearer` no son vulnerables a CSRF (el navegador no
 * adjunta ese header automáticamente).
 */
export interface RequireAllowedOriginOptions {
  /**
   * Paths (relativos al punto de montaje, p. ej. `/refresh`) donde un request
   * sin `Origin` ni `Referer` también se rechaza. Se comparan sin distinguir
   * mayúsculas y sin la barra final, igual que el router de Express.
   */
  strictPaths?: readonly string[];
}

function normalizePath(path: string): string {
  const lower = path.toLowerCase();
  return lower.length > 1 ? lower.replace(/\/+$/, '') : lower;
}

export function requireAllowedOrigin(
  allowedOrigins: readonly string[],
  options: RequireAllowedOriginOptions = {},
): RequestHandler {
  const allowed = new Set(allowedOrigins);
  const strictPaths = new Set((options.strictPaths ?? []).map(normalizePath));

  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!STATE_CHANGING_METHODS.has(req.method)) {
      next();
      return;
    }

    const origin = req.headers.origin;
    if (typeof origin === 'string') {
      if (!allowed.has(origin)) {
        throw new ApiError(403, ORIGIN_NOT_ALLOWED_MESSAGE);
      }
      next();
      return;
    }

    const referer = req.headers.referer;
    if (typeof referer === 'string') {
      const derived = refererOrigin(referer);
      if (derived === null || !allowed.has(derived)) {
        throw new ApiError(403, ORIGIN_NOT_ALLOWED_MESSAGE);
      }
      next();
      return;
    }

    if (strictPaths.has(normalizePath(req.path))) {
      throw new ApiError(403, ORIGIN_NOT_ALLOWED_MESSAGE);
    }
    next();
  };
}
