import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import { INVALID_COMUNA_IDS_CASES } from '../../helpers/comunasTestUtils';
import {
  __lockTimeoutSets,
  __rawLockLog,
  __resetMockPrisma,
  __seedUserComunas,
  __storedUserComunas,
  __transactionOptions,
} from '../../helpers/prismaMock';
import { TX_OPTIONS } from '../../../src/config/transactions';
import { COMUNAS_COUNT_ERROR } from '../../../src/modules/comunas/validation';

describe('GET /api/users/me y PUT /api/users/me/comunas (SCRUM-45)', () => {
  let app: ReturnType<typeof createTestApp>;
  let user: TestUser;
  let other: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    user = await seedUser('yo@fenix.app', 'Yo Mismo');
    other = await seedUser('otro@fenix.app', 'Otro');
  });

  function linksOf(userId: string): string[] {
    return __storedUserComunas()
      .filter((link) => link.userId === userId)
      .map((link) => link.comunaId)
      .sort();
  }

  it('GET /me sin comunas → 200 { user: { id, email, nombre, createdAt, comunas: [] } }', async () => {
    const res = await request(app).get('/api/users/me').set('Authorization', bearer(user));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'success',
      data: {
        user: {
          id: user.id,
          email: 'yo@fenix.app',
          nombre: 'Yo Mismo',
          createdAt: '2026-10-20T12:00:00.000Z',
          comunas: [],
        },
      },
    });
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
  });

  it('GET /me devuelve SOLO mis comunas, ordenadas por nombre (es)', async () => {
    await __seedUserComunas(user.id, ['providencia', 'nunoa', 'macul']);
    await __seedUserComunas(other.id, ['santiago']);
    const res = await request(app).get('/api/users/me').set('Authorization', bearer(user));
    expect(res.body.data.user.comunas).toEqual([
      { id: 'macul', nombre: 'Macul' },
      { id: 'nunoa', nombre: 'Ñuñoa' },
      { id: 'providencia', nombre: 'Providencia' },
    ]);
  });

  it('sin token → 401 (GET y PUT)', async () => {
    const get = await request(app).get('/api/users/me');
    const put = await request(app).put('/api/users/me/comunas').send({ comunaIds: ['nunoa'] });
    expect(get.status).toBe(401);
    expect(put.status).toBe(401);
    expect(__storedUserComunas()).toEqual([]);
  });

  it('token válido de un usuario que ya no existe → 401 (GET y PUT)', async () => {
    const ghost = { id: 'mock-user-999', email: 'ghost@fenix.app' };
    const get = await request(app).get('/api/users/me').set('Authorization', bearer(ghost));
    const put = await request(app)
      .put('/api/users/me/comunas')
      .set('Authorization', bearer(ghost))
      .send({ comunaIds: ['nunoa'] });
    expect(get.status).toBe(401);
    expect(put.status).toBe(401);
    expect(put.body.message).toBe('Sesión inválida o expirada');
    expect(__storedUserComunas()).toEqual([]);
  });

  it('AC-A5: PUT REEMPLAZA (no suma) y responde el shape de GET /me', async () => {
    await __seedUserComunas(user.id, ['nunoa', 'macul']);
    await __seedUserComunas(other.id, ['nunoa']);

    const res = await request(app)
      .put('/api/users/me/comunas')
      .set('Authorization', bearer(user))
      .send({ comunaIds: ['santiago', 'la-reina'] });

    expect(res.status).toBe(200);
    expect(res.body.data.user).toMatchObject({ id: user.id, email: user.email, nombre: user.nombre });
    expect(res.body.data.user.comunas).toEqual([
      { id: 'la-reina', nombre: 'La Reina' },
      { id: 'santiago', nombre: 'Santiago' },
    ]);
    expect(linksOf(user.id)).toEqual(['la-reina', 'santiago']);
    expect(linksOf(other.id)).toEqual(['nunoa']); // no toca a otros usuarios

    const me = await request(app).get('/api/users/me').set('Authorization', bearer(user));
    expect(me.body.data).toEqual(res.body.data);
  });

  it('PUT con el mismo set es idempotente', async () => {
    for (let i = 0; i < 2; i += 1) {
      const res = await request(app)
        .put('/api/users/me/comunas')
        .set('Authorization', bearer(user))
        .send({ comunaIds: ['nunoa'] });
      expect(res.status).toBe(200);
    }
    expect(linksOf(user.id)).toEqual(['nunoa']);
  });

  it('PUT corre en UNA transacción con lock_timeout, TX_OPTIONS y lock FOR UPDATE del usuario', async () => {
    await request(app)
      .put('/api/users/me/comunas')
      .set('Authorization', bearer(user))
      .send({ comunaIds: ['nunoa'] });
    expect(__transactionOptions()).toEqual([TX_OPTIONS]);
    expect(__lockTimeoutSets()).toBe(1);
    expect(__rawLockLog()).toEqual(['user:update']);
  });

  it.each(INVALID_COMUNA_IDS_CASES)('AC-A4: PUT con $name → 400 sin cambiar nada', async ({ value, message }) => {
    await __seedUserComunas(user.id, ['macul']);
    const res = await request(app)
      .put('/api/users/me/comunas')
      .set('Authorization', bearer(user))
      .send({ comunaIds: value });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Datos de comunas inválidos',
      errors: [{ field: 'comunaIds', message }],
    });
    expect(linksOf(user.id)).toEqual(['macul']);
  });

  it('PUT sin body / sin comunaIds → 400', async () => {
    const res = await request(app).put('/api/users/me/comunas').set('Authorization', bearer(user)).send({});
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'comunaIds', message: COMUNAS_COUNT_ERROR }]);
  });
});
