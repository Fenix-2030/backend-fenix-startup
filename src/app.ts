import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import { requireAllowedOrigin } from './middleware/requireAllowedOrigin';
import { attendanceRouter } from './modules/attendance/routes';
import type { GoogleVerifier } from './modules/auth/google';
import { authRouter } from './modules/auth/routes';
import { teamAvailabilityRouter, userAvailabilityRouter } from './modules/availability/routes';
import { callupsRouter } from './modules/callups/routes';
import { comunasRouter } from './modules/comunas/routes';
import { teamFormationRouter } from './modules/formation/routes';
import { invitesRouter, teamInviteLinkRouter } from './modules/invites/routes';
import { matchesRouter } from './modules/matches/routes';
import { notificationsRouter } from './modules/notifications/routes';
import { postsRouter } from './modules/posts/routes';
import { teamsRouter } from './modules/teams/routes';
import { usersRouter } from './modules/users/routes';
import { venueShareRouter } from './modules/venues/share';
import { venuesRouter } from './modules/venues/routes';
import { ApiError } from './utils/httpError';
import { mapPrismaError } from './utils/prismaErrors';

const DEFAULT_CORS_ORIGIN = 'http://localhost:5173';
/** SCRUM-152: cabeceras no safelisted que el frontend (orígenes permitidos) puede leer. */
const CORS_EXPOSED_HEADERS = ['Retry-After'];

/**
 * Punto de montaje de auth: lo usan el guard CSRF y el router. Una sola
 * constante para que no puedan divergir (si divergen, la protección
 * desaparece en silencio). Review SCRUM-25, O4.
 */
export const AUTH_BASE_PATH = '/api/auth';
/** Endpoints de auth que usan la cookie refresh: fail-closed sin Origin/Referer (O1). */
export const AUTH_COOKIE_PATHS = ['/refresh', '/logout'] as const;

/**
 * Status 4xx que Express o body-parser adjuntan a sus propios errores (p. ej.
 * el router marca con 400 el URIError de un parámetro con percent-encoding
 * inválido, como `/api/teams/%E0%A4%A`; body-parser usa 413/415). Sin este
 * mapeo esos errores caían al 500 genérico (SCRUM-44 D1). Devuelve null si el
 * error no trae un status de cliente válido.
 */
function clientErrorStatus(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) {
    return null;
  }
  const candidate = (err as { status?: unknown; statusCode?: unknown }).status ??
    (err as { statusCode?: unknown }).statusCode;
  if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate < 500) {
    return candidate;
  }
  return null;
}

/** Mensaje fijo por tipo de error de cliente: nunca se reenvía el message interno. */
function clientErrorMessage(err: unknown, status: number): string {
  if (err instanceof URIError) {
    return 'Parámetro de URL inválido';
  }
  if (status === 413) {
    return 'El body excede el tamaño permitido';
  }
  return 'Solicitud inválida';
}

/**
 * Middleware de manejo de errores: responde SIEMPRE JSON consistente, sin
 * stack traces ni rutas locales en producción. Los errores de parseo de JSON
 * (express.json con body malformado) responden 400; los ApiError responden
 * su status con el envelope; los errores de Prisma con mapeo compartido
 * (`mapPrismaError`, p. ej. P2028 → 503) se convierten en ApiError; el resto,
 * 500 genérico.
 */
export function errorHandler(
  rawErr: unknown,
  _req: express.Request,
  res: express.Response,
  _next: express.NextFunction,
): void {
  const err = mapPrismaError(rawErr) ?? rawErr;
  if (err instanceof ApiError) {
    const payload: Record<string, unknown> = { status: 'error', message: err.message };
    if (err.errors) {
      payload.errors = err.errors;
    }
    if (err.retryAfterSeconds !== undefined) {
      res.set('Retry-After', String(err.retryAfterSeconds));
    }
    res.status(err.status).json(payload);
    return;
  }

  const isParseError =
    typeof err === 'object' &&
    err !== null &&
    'type' in err &&
    (err as { type?: unknown }).type === 'entity.parse.failed';

  if (isParseError) {
    res.status(400).json({ status: 'error', message: 'JSON inválido en el body' });
    return;
  }

  const clientStatus = clientErrorStatus(err);
  if (clientStatus !== null) {
    res.status(clientStatus).json({ status: 'error', message: clientErrorMessage(err, clientStatus) });
    return;
  }

  const payload: Record<string, unknown> = {
    status: 'error',
    message: 'Internal server error',
  };
  if (process.env.NODE_ENV !== 'production' && err instanceof Error && err.stack) {
    payload.stack = err.stack;
  }
  res.status(500).json(payload);
}

export interface AppOptions {
  /** Orígenes CORS permitidos (con credentials). Default: localhost:5173 (dev). */
  corsOrigins?: string[];
  /** Cookie refresh con Secure + SameSite=None (prod, dominios distintos). */
  cookieSecure?: boolean;
  /** Secreto HS256. En prod lo valida loadEnv (fail-fast); acá es inyectable para tests. */
  jwtSecret?: string;
  /**
   * Saltos de proxy confiables (SCRUM-26). >0 → `app.set('trust proxy', n)`:
   * req.ip (y por lo tanto el rate limit por IP) usa la IP del cliente que
   * agrega el proxy, no la del proxy. Default 0 (sin proxy, dev y tests).
   */
  trustProxy?: number;
  /** SCRUM-14: verificador de ID tokens de Google (null = login con Google desactivado). */
  googleVerifier?: GoogleVerifier | null;
  /**
   * SCRUM-193: origen de la app web para los enlaces de invitación (`APP_BASE_URL`).
   * null/ausente = primer origen de `corsOrigins`.
   */
  appBaseUrl?: string | null;
}

/**
 * Factory de la aplicación Express. No arranca el servidor ni lee env vars:
 * permite testear la app sin bindear un puerto (supertest). La config de
 * entorno real se inyecta desde src/index.ts vía loadEnv().
 */
export function createApp(options: AppOptions = {}): express.Express {
  const app = express();
  if (options.trustProxy && options.trustProxy > 0) {
    app.set('trust proxy', options.trustProxy);
  }
  const corsOrigins = options.corsOrigins ?? [DEFAULT_CORS_ORIGIN];

  // SCRUM-152: `Retry-After` (503 SERVICE_BUSY) no es safelisted; se expone
  // solo a orígenes permitidos, así un origen no permitido recibe exactamente
  // las mismas cabeceras CORS que antes.
  app.use(
    cors((req, callback) => {
      const origin = req.headers.origin;
      const allowed = typeof origin === 'string' && corsOrigins.includes(origin);
      callback(null, {
        origin: corsOrigins,
        credentials: true,
        ...(allowed ? { exposedHeaders: CORS_EXPOSED_HEADERS } : {}),
      });
    }),
  );

  // SCRUM-25: la cookie refresh viaja con SameSite=None en prod, así que los
  // endpoints de auth que la usan validan Origin/Referer contra la allowlist
  // CORS. Va ANTES de express.json/cookieParser (y del rate limit del router):
  // un request rechazado no parsea body, no lee cookies ni toca la DB.
  app.use(AUTH_BASE_PATH, requireAllowedOrigin(corsOrigins, { strictPaths: AUTH_COOKIE_PATHS }));

  app.use(express.json());
  app.use(cookieParser());

  app.use(
    '/share/venues',
    venueShareRouter({
      frontendOrigin: options.appBaseUrl ?? corsOrigins[0] ?? DEFAULT_CORS_ORIGIN,
    }),
  );

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use(
    AUTH_BASE_PATH,
    authRouter({
      jwtSecret: options.jwtSecret ?? '',
      cookieSecure: options.cookieSecure ?? false,
      googleVerifier: options.googleVerifier ?? null,
    }),
  );

  // SCRUM-45: catálogo de comunas PÚBLICO (sin requireAuth: el registro lo
  // necesita antes del login) y perfil del usuario autenticado.
  app.use('/api/comunas', comunasRouter());
  // SCRUM-224 (gestión deportiva §3): disponibilidad semanal del jugador. Van ANTES de
  // usersRouter y de los routers de /api/teams; solo atienden `/me/availability` y
  // `/:teamId/availability`, lo demás sigue de largo.
  app.use('/api/users', userAvailabilityRouter({ jwtSecret: options.jwtSecret ?? '' }));
  app.use('/api/teams', teamAvailabilityRouter({ jwtSecret: options.jwtSecret ?? '' }));
  app.use('/api/users', usersRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // SCRUM-193 (contrato SCRUM-192 §1): invitación por enlace. `url` del enlace =
  // `<origen de la app>/i/<token>`. El origen sale de APP_BASE_URL si está definida; si no,
  // del primer origen de CORS_ORIGINS (con un solo origen, que es el caso normal, coinciden).
  const inviteOptions = {
    jwtSecret: options.jwtSecret ?? '',
    appBaseUrl: options.appBaseUrl ?? corsOrigins[0] ?? DEFAULT_CORS_ORIGIN,
  };
  // Rutas del capitán: van ANTES de teamsRouter y solo atienden /:teamId/invite-link…
  app.use('/api/teams', teamInviteLinkRouter(inviteOptions));
  // Vista pública (sin sesión) y aceptación (con sesión) por token.
  app.use('/api/invites', invitesRouter(inviteOptions));

  // Wire-contract SCRUM-15: montado bajo el MISMO prefijo /api que auth.
  // SCRUM-203: pizarra táctica; va ANTES de teamsRouter y solo atiende /:teamId/formation.
  app.use('/api/teams', teamFormationRouter({ jwtSecret: options.jwtSecret ?? '' }));
  app.use('/api/teams', teamsRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // Wire-contract SCRUM-16: canchas, montado bajo /api como auth y teams.
  app.use('/api/venues', venuesRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // SCRUM-226 (CONTRATO de gestión deportiva §4): convocatoria del partido. Va ANTES de
  // matchesRouter y solo atiende /:matchId/callup…
  app.use('/api/matches', callupsRouter({ jwtSecret: options.jwtSecret ?? '' }));
  // SCRUM-228 (CONTRATO §5): asistencia al partido. Igual que la convocatoria: antes de
  // matchesRouter y solo atiende /:matchId/attendance.
  app.use('/api/matches', attendanceRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // Wire-contract SCRUM-17: partidos (match-path), montado bajo /api.
  app.use('/api/matches', matchesRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // Contrato del Muro (SCRUM-170, épica SCRUM-169): publicaciones, montado bajo /api.
  app.use('/api/posts', postsRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // SCRUM-195 (épica SCRUM-192): notificaciones del usuario autenticado.
  app.use('/api/notifications', notificationsRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // Handler 404 genérico: responde JSON consistente en rutas inexistentes.
  app.use((_req, res) => {
    res.status(404).json({ status: 'error', message: 'Not found' });
  });

  // Error handler SIEMPRE al final: captura errores de parseo y de rutas.
  app.use(errorHandler);

  return app;
}
