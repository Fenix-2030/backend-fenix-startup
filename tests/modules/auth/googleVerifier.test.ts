const verifyIdToken = jest.fn();

jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({ verifyIdToken })),
}));

import { OAuth2Client } from 'google-auth-library';
import { GOOGLE_INVALID_MESSAGE, createGoogleVerifier } from '../../../src/modules/auth/google';

const CLIENT_ID = '123-abc.apps.googleusercontent.com';

describe('createGoogleVerifier (SCRUM-14)', () => {
  beforeEach(() => {
    verifyIdToken.mockReset();
  });

  it('verifica contra NUESTRO client ID como audiencia y mapea la identidad', async () => {
    verifyIdToken.mockResolvedValue({
      getPayload: () => ({ sub: 'g-1', email: 'ana@gmail.com', email_verified: true, name: 'Ana' }),
    });
    const verify = createGoogleVerifier(CLIENT_ID);

    await expect(verify('token')).resolves.toEqual({ sub: 'g-1', email: 'ana@gmail.com', emailVerified: true, name: 'Ana' });
    expect(OAuth2Client).toHaveBeenCalledWith(CLIENT_ID);
    expect(verifyIdToken).toHaveBeenCalledWith({ idToken: 'token', audience: CLIENT_ID });
  });

  it('email_verified ausente o distinto de true cuenta como NO verificado; nombre ausente → null', async () => {
    verifyIdToken.mockResolvedValue({ getPayload: () => ({ sub: 'g-1', email: 'ana@gmail.com', email_verified: 'true' }) });
    await expect(createGoogleVerifier(CLIENT_ID)('token')).resolves.toMatchObject({ emailVerified: false, name: null });
  });

  it('firma, audiencia, emisor o expiración inválidos (la librería lanza) → 401 genérico', async () => {
    verifyIdToken.mockRejectedValue(new Error('Wrong recipient, payload audience != requiredAudience'));
    await expect(createGoogleVerifier(CLIENT_ID)('token')).rejects.toMatchObject({ status: 401, message: GOOGLE_INVALID_MESSAGE });
  });

  it.each([undefined, {}, { sub: '', email: 'a@b.c' }, { sub: 'g-1' }])('payload incompleto → 401 (%j)', async (payload) => {
    verifyIdToken.mockResolvedValue({ getPayload: () => payload });
    await expect(createGoogleVerifier(CLIENT_ID)('token')).rejects.toMatchObject({ status: 401 });
  });
});
