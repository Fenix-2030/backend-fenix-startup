/**
 * Error de API con status HTTP y (opcionalmente) errores de validación por
 * campo. El errorHandler de `src/app.ts` lo serializa con el envelope
 * `{ status: 'error', message, errors? }` — nunca con stack en producción.
 * Con `retryAfterSeconds` agrega la cabecera `Retry-After` (SCRUM-152).
 */
export interface FieldError {
  field: string;
  /** SCRUM-170: código estable para el frontend (p. ej. `OFFENSIVE_CONTENT`). Opcional. */
  code?: string;
  message: string;
}

export interface ApiErrorOptions {
  /**
   * SCRUM-152: segundos para la cabecera `Retry-After` (solo errores
   * transitorios, p. ej. 503 SERVICE_BUSY). Sin valor, no se envía.
   */
  retryAfterSeconds?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly errors?: FieldError[];
  readonly retryAfterSeconds?: number;

  constructor(status: number, message: string, errors?: FieldError[], options: ApiErrorOptions = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errors = errors;
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}
