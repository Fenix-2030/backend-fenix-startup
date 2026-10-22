import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import { authRouter } from './modules/auth/routes';
import { matchesRouter } from './modules/matches/routes';
import { teamsRouter } from './modules/teams/routes';
import { venuesRouter } from './modules/venues/routes';
import { ApiError } from './utils/httpError';
import { mapPrismaError } from './utils/prismaErrors';

const DEFAULT_CORS_ORIGIN = 'http://localhost:5173';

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
}

/**
 * Factory de la aplicación Express. No arranca el servidor ni lee env vars:
 * permite testear la app sin bindear un puerto (supertest). La config de
 * entorno real se inyecta desde src/index.ts vía loadEnv().
 */
export function createApp(options: AppOptions = {}): express.Express {
  const app = express();

  app.use(
    cors({
      origin: options.corsOrigins ?? [DEFAULT_CORS_ORIGIN],
      credentials: true,
    }),
  );
  app.use(express.json());
  app.use(cookieParser());

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use(
    '/api/auth',
    authRouter({
      jwtSecret: options.jwtSecret ?? '',
      cookieSecure: options.cookieSecure ?? false,
    }),
  );

  // Wire-contract SCRUM-15: montado bajo el MISMO prefijo /api que auth.
  app.use('/api/teams', teamsRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // Wire-contract SCRUM-16: canchas, montado bajo /api como auth y teams.
  app.use('/api/venues', venuesRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // Wire-contract SCRUM-17: partidos (match-path), montado bajo /api.
  app.use('/api/matches', matchesRouter({ jwtSecret: options.jwtSecret ?? '' }));

  // Handler 404 genérico: responde JSON consistente en rutas inexistentes.
  app.use((_req, res) => {
    res.status(404).json({ status: 'error', message: 'Not found' });
  });

  // Error handler SIEMPRE al final: captura errores de parseo y de rutas.
  app.use(errorHandler);

  return app;
}
