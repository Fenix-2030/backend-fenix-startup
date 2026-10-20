/**
 * Error de API con status HTTP y (opcionalmente) errores de validación por
 * campo. El errorHandler de `src/app.ts` lo serializa con el envelope
 * `{ status: 'error', message, errors? }` — nunca con stack en producción.
 */
export interface FieldError {
  field: string;
  message: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly errors?: FieldError[];

  constructor(status: number, message: string, errors?: FieldError[]) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errors = errors;
  }
}
