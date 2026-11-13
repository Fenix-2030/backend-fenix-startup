/**
 * SCRUM-176 (slice B): `reviver` de `express.json()` que rechaza cualquier
 * clave o string del body con U+0000. Postgres no acepta NUL en `text`
 * (SQLSTATE 22021) y sin esto llegaba como 500 genérico desde cualquier
 * endpoint. Lanzar dentro del reviver hace que body-parser responda con su
 * error `entity.parse.failed` (400), que el errorHandler ya traduce a
 * `{ status: 'error', message: 'JSON inválido en el body' }`.
 */
export function rejectNulReviver(key: string, value: unknown): unknown {
  if (key.includes('\u0000') || (typeof value === 'string' && value.includes('\u0000'))) {
    throw new SyntaxError('El body contiene un carácter NUL');
  }
  return value;
}
