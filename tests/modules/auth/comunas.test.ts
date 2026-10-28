import request from 'supertest';
import { createTestApp, VALID_EMAIL, VALID_NOMBRE, VALID_PASSWORD } from '../../helpers/authTestUtils';
import { INVALID_COMUNA_IDS_CASES } from '../../helpers/comunasTestUtils';
import {
  __lockTimeoutSets,
  __resetMockPrisma,
  __storedUserComunas,
  __storedUsers,
  __transactionOptions,
} from '../../helpers/prismaMock';
import { TX_OPTIONS } from '../../../src/config/transactions';

describe('Auth con comunas (SCRUM-45)', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  function register(app: ReturnType<typeof createTestApp>, extra: Record<string, unknown> = {}): request.Test {
    return request(app)
      .post('/api/auth/register')
      .send({ email: VALID_EMAIL, password: VALID_PASSWORD, nombre: VALID_NOMBRE, ...extra });
  }

  it('AC-A3: register con 2 comunas válidas → 201 y user.comunas con esas 2 (ordenadas)', async () => {
    const res = await register(createTestApp(), { comunaIds: ['providencia', 'nunoa'] });

    expect(res.status).toBe(201);
    expect(res.body.data.user.comunas).toEqual([
      { id: 'nunoa', nombre: 'Ñuñoa' },
      { id: 'providencia', nombre: 'Providencia' },
    ]);
    const userId = res.body.data.user.id as string;
    expect(__storedUserComunas().filter((l) => l.userId === userId).map((l) => l.comunaId).sort()).toEqual([
      'nunoa',
      'providencia',
    ]);
    // Usuario + comunas en UNA interactive transaction con lock_timeout.
    expect(__transactionOptions()).toEqual([TX_OPTIONS]);
    expect(__lockTimeoutSets()).toBe(1);
  });

  it('AC-A3: register sin comunaIds → 201 con comunas: [] y sin filas de user_comunas', async () => {
    const res = await register(createTestApp());
    expect(res.status).toBe(201);
    expect(res.body.data.user.comunas).toEqual([]);
    expect(__storedUserComunas()).toEqual([]);
  });

  it.each(INVALID_COMUNA_IDS_CASES)('AC-A4: register con $name → 400 sin crear usuario', async ({ value, message }) => {
    const res = await register(createTestApp(), { comunaIds: value });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Datos de registro inválidos',
      errors: [{ field: 'comunaIds', message }],
    });
    expect(__storedUsers()).toEqual([]);
    expect(__storedUserComunas()).toEqual([]);
  });

  it('el error de comunaIds se acumula con los de otros campos', async () => {
    const res = await request(createTestApp())
      .post('/api/auth/register')
      .send({ email: 'malo', password: VALID_PASSWORD, nombre: VALID_NOMBRE, comunaIds: [] });
    expect(res.status).toBe(400);
    expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual(['email', 'comunaIds']);
  });

  it('email duplicado con comunas → 409 y no agrega comunas al usuario existente', async () => {
    const app = createTestApp();
    await register(app, { comunaIds: ['macul'] });
    const res = await register(app, { comunaIds: ['nunoa'] });
    expect(res.status).toBe(409);
    expect(__storedUserComunas().map((l) => l.comunaId)).toEqual(['macul']);
  });

  it('login devuelve user.comunas', async () => {
    const app = createTestApp();
    await register(app, { comunaIds: ['santiago'] });
    const res = await request(app).post('/api/auth/login').send({ email: VALID_EMAIL, password: VALID_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.data.user.comunas).toEqual([{ id: 'santiago', nombre: 'Santiago' }]);
  });

  it('refresh no devuelve user (sin cambios de contrato)', async () => {
    const app = createTestApp();
    const reg = await register(app);
    const cookie = reg.headers['set-cookie'] as unknown as string[];
    const res = await request(app)
      .post('/api/auth/refresh')
      .set('Origin', 'http://localhost:5173') // SCRUM-25: /refresh exige Origin
      .set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.user).toBeUndefined();
  });
});
