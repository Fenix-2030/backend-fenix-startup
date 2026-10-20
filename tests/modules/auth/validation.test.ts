import { validateLogin, validateRegister } from '../../../src/modules/auth/validation';

const VALID = { email: 'capitan@fenix.app', password: 'password123', nombre: 'Capitán Fénix' };

describe('validateRegister (unit)', () => {
  it('normaliza email (trim + lowercase) y nombre (trim), conserva password tal cual', () => {
    const result = validateRegister({
      email: '  CAPITAN@Fenix.APP  ',
      password: ' password123 ',
      nombre: '   Ana Torres   ',
    });
    expect(result.errors).toEqual([]);
    expect(result.value).toEqual({
      email: 'capitan@fenix.app',
      password: ' password123 ',
      nombre: 'Ana Torres',
    });
  });

  it.each([
    { desc: 'sin @', email: 'no-at-sign.com' },
    { desc: 'sin dominio con punto', email: 'a@b' },
    { desc: 'vacio', email: '' },
    { desc: 'solo espacios', email: '   ' },
    { desc: '255 chars', email: `${'a'.repeat(245)}@fenix.app` },
    { desc: 'no string', email: 42 },
  ])('rechaza email inválido: $desc', ({ email }) => {
    const result = validateRegister({ ...VALID, email });
    expect(result.value).toBeNull();
    expect(result.errors).toEqual([
      { field: 'email', message: 'El email es inválido' },
    ]);
  });

  it('acepta email de 254 chars', () => {
    const email = `${'a'.repeat(244)}@fenix.app`;
    const result = validateRegister({ ...VALID, email });
    expect(result.value?.email).toBe(email);
  });

  it.each([
    { desc: '7 chars', password: '1234567' },
    { desc: '73 bytes', password: 'a'.repeat(73) },
    { desc: 'multibyte >72 bytes (37 ñ)', password: 'ñ'.repeat(37) },
    { desc: 'no string', password: null },
  ])('rechaza password inválida: $desc', ({ password }) => {
    const result = validateRegister({ ...VALID, password });
    expect(result.value).toBeNull();
    expect(result.errors).toEqual([
      { field: 'password', message: 'La contraseña debe tener entre 8 y 72 bytes' },
    ]);
  });

  it.each([
    { desc: '8 bytes exactos', password: '12345678' },
    { desc: '72 bytes exactos', password: 'a'.repeat(72) },
    { desc: '36 ñ multibyte = 72 bytes exactos', password: 'ñ'.repeat(36) },
  ])('acepta password válida: $desc', ({ password }) => {
    const result = validateRegister({ ...VALID, password });
    expect(result.value?.password).toBe(password);
  });

  it.each([
    { desc: '1 char', nombre: 'J' },
    { desc: 'espacios (queda vacío tras trim)', nombre: '   ' },
    { desc: '101 chars', nombre: 'a'.repeat(101) },
    { desc: 'no string', nombre: ['x'] },
  ])('rechaza nombre inválido: $desc', ({ nombre }) => {
    const result = validateRegister({ ...VALID, nombre });
    expect(result.value).toBeNull();
    expect(result.errors).toEqual([
      { field: 'nombre', message: 'El nombre debe tener entre 2 y 100 caracteres' },
    ]);
  });

  it('acepta nombre de 2 y 100 chars (límites)', () => {
    expect(validateRegister({ ...VALID, nombre: 'Jo' }).value?.nombre).toBe('Jo');
    expect(validateRegister({ ...VALID, nombre: 'a'.repeat(100) }).value?.nombre).toBe(
      'a'.repeat(100),
    );
  });

  it('body no-objeto (array/null/string) → errors para los 3 campos', () => {
    for (const body of [null, [], 'texto', 7]) {
      const result = validateRegister(body);
      expect(result.value).toBeNull();
      expect(result.errors.map((e) => e.field)).toEqual(['email', 'password', 'nombre']);
    }
  });

  it('acumula varios errores por campo en el orden email, password, nombre', () => {
    const result = validateRegister({ email: 'x', password: 'corta', nombre: 'J' });
    expect(result.errors.map((e) => e.field)).toEqual(['email', 'password', 'nombre']);
  });
});

describe('validateLogin (unit)', () => {
  it('valida email y password (sin nombre) y normaliza el email', () => {
    const result = validateLogin({ email: '  CAPITAN@Fenix.APP ', password: 'password123' });
    expect(result.errors).toEqual([]);
    expect(result.value).toEqual({ email: 'capitan@fenix.app', password: 'password123' });
  });

  it('reporta email y password inválidos juntos', () => {
    const result = validateLogin({ email: 'x', password: 'corta' });
    expect(result.value).toBeNull();
    expect(result.errors.map((e) => e.field)).toEqual(['email', 'password']);
  });

  it('ignora campos extra (nombre) y body no-objeto da ambos errores', () => {
    expect(validateLogin({ ...VALID }).value).toEqual({
      email: VALID.email,
      password: VALID.password,
    });
    const result = validateLogin('no-objeto');
    expect(result.errors.map((e) => e.field)).toEqual(['email', 'password']);
  });
});
