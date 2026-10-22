import type { FieldError } from '../../utils/httpError';
import { validateOptionalComunaIds } from '../comunas/validation';

export interface RegisterInput {
  email: string;
  password: string;
  nombre: string;
  /** SCRUM-45: opcional; si viene, 1..5 ids sin repetir (existencia: en el servicio). */
  comunaIds?: string[];
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface ValidationResult<T> {
  errors: FieldError[];
  value: T | null;
}

const EMAIL_MAX_LENGTH = 254;
const NOMBRE_MIN_LENGTH = 2;
const NOMBRE_MAX_LENGTH = 100;
const PASSWORD_MIN_BYTES = 8;
const PASSWORD_MAX_BYTES = 72;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const EMAIL_ERROR = 'El email es inválido';
const PASSWORD_ERROR = 'La contraseña debe tener entre 8 y 72 bytes';
const NOMBRE_ERROR = 'El nombre debe tener entre 2 y 100 caracteres';

function validateEmail(raw: unknown): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string') {
    return { errors: [{ field: 'email', message: EMAIL_ERROR }], value: null };
  }
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > EMAIL_MAX_LENGTH || !EMAIL_PATTERN.test(email)) {
    return { errors: [{ field: 'email', message: EMAIL_ERROR }], value: null };
  }
  return { errors: [], value: email };
}

function validatePassword(raw: unknown): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string') {
    return { errors: [{ field: 'password', message: PASSWORD_ERROR }], value: null };
  }
  const byteLength = Buffer.byteLength(raw, 'utf8');
  if (byteLength < PASSWORD_MIN_BYTES || byteLength > PASSWORD_MAX_BYTES) {
    return { errors: [{ field: 'password', message: PASSWORD_ERROR }], value: null };
  }
  return { errors: [], value: raw };
}

function validateNombre(raw: unknown): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string') {
    return { errors: [{ field: 'nombre', message: NOMBRE_ERROR }], value: null };
  }
  const nombre = raw.trim();
  if (nombre.length < NOMBRE_MIN_LENGTH || nombre.length > NOMBRE_MAX_LENGTH) {
    return { errors: [{ field: 'nombre', message: NOMBRE_ERROR }], value: null };
  }
  return { errors: [], value: nombre };
}

function asRecord(body: unknown): Record<string, unknown> {
  return typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
}

export function validateRegister(body: unknown): ValidationResult<RegisterInput> {
  const record = asRecord(body);
  const email = validateEmail(record.email);
  const password = validatePassword(record.password);
  const nombre = validateNombre(record.nombre);
  const comunaIds = validateOptionalComunaIds(record.comunaIds);
  const errors = [...email.errors, ...password.errors, ...nombre.errors, ...comunaIds.errors];
  if (
    email.value === null ||
    password.value === null ||
    nombre.value === null ||
    (comunaIds.present && comunaIds.value === null)
  ) {
    return { errors, value: null };
  }
  const value: RegisterInput = { email: email.value, password: password.value, nombre: nombre.value };
  if (comunaIds.value !== null) {
    value.comunaIds = comunaIds.value;
  }
  return { errors: [], value };
}

export function validateLogin(body: unknown): ValidationResult<LoginInput> {
  const record = asRecord(body);
  const email = validateEmail(record.email);
  const password = validatePassword(record.password);
  const errors = [...email.errors, ...password.errors];
  if (email.value === null || password.value === null) {
    return { errors, value: null };
  }
  return { errors: [], value: { email: email.value, password: password.value } };
}
