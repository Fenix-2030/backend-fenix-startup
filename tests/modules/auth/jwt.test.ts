import jwt from 'jsonwebtoken';
import { ApiError } from '../../../src/utils/httpError';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  signAccessToken,
  signRefreshToken,
  verifyRefreshToken,
} from '../../../src/modules/auth/jwt';

const SECRET = 'unit-test-secret-de-mas-de-32-caracteres-para-jwt';

describe('signAccessToken / signRefreshToken (unit)', () => {
  it('access: HS256 con sub, email, type=access y exp ≈ 15 min', () => {
    const token = signAccessToken({ userId: 'user-1', email: 'a@b.co' }, SECRET);
    const claims = jwt.verify(token, SECRET) as jwt.JwtPayload;
    expect(claims.sub).toBe('user-1');
    expect(claims.email).toBe('a@b.co');
    expect(claims.type).toBe('access');
    expect(claims.exp! - claims.iat!).toBe(ACCESS_TOKEN_TTL_SECONDS);
  });

  it('refresh: HS256 con sub, type=refresh, sin email y exp ≈ 7 días', () => {
    const token = signRefreshToken({ userId: 'user-1' }, SECRET);
    const claims = jwt.verify(token, SECRET) as jwt.JwtPayload;
    expect(claims.sub).toBe('user-1');
    expect(claims.type).toBe('refresh');
    expect(claims.email).toBeUndefined();
    expect(claims.exp! - claims.iat!).toBe(REFRESH_TOKEN_TTL_SECONDS);
  });
});

describe('verifyRefreshToken (unit)', () => {
  it('acepta un refresh válido y devuelve sus claims', () => {
    const token = signRefreshToken({ userId: 'user-7' }, SECRET);
    expect(verifyRefreshToken(token, SECRET)).toEqual({ sub: 'user-7', type: 'refresh', iat: expect.any(Number) });
  });

  it.each([
    { desc: 'firma inválida', make: () => signRefreshToken({ userId: 'u' }, 'otro-secreto-de-32-caracteres-minimo-x') },
    { desc: 'token expirado', make: () => jwt.sign({ type: 'refresh' }, SECRET, { subject: 'u', expiresIn: '-5s' }) },
    { desc: 'token corrupto', make: () => `${signRefreshToken({ userId: 'u' }, SECRET)}tampered` },
    { desc: 'access usado como refresh', make: () => signAccessToken({ userId: 'u', email: 'a@b.co' }, SECRET) },
    { desc: 'sin claim type', make: () => jwt.sign({ sub: 'u' }, SECRET, { expiresIn: '7d' }) },
    { desc: 'sub no string', make: () => jwt.sign({ type: 'refresh', sub: 42 }, SECRET, { expiresIn: '7d' }) },
    { desc: 'payload no objeto', make: () => jwt.sign('solo-un-string', SECRET) },
  ])('rechaza con 401 (fail-closed): $desc', ({ make }) => {
    expect(() => verifyRefreshToken(make(), SECRET)).toThrow(
      expect.objectContaining<Partial<ApiError>>({
        status: 401,
        message: 'Sesión inválida o expirada',
      }),
    );
  });
});
