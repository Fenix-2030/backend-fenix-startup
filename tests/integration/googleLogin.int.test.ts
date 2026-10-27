import request from 'supertest';
import { createApp } from '../../src/app';
import type { GoogleIdentity } from '../../src/modules/auth/google';
import { INTEGRATION_JWT_SECRET, describeIntegration, prisma, resetDatabase } from './helpers/db';

/**
 * SCRUM-14 contra PostgreSQL 17 REAL: columnas nuevas (passwordHash NULL,
 * googleSub UNIQUE, sessionsValidAfter), unión de cuentas por correo y el
 * índice único que impide dos usuarios con la misma cuenta de Google aun con
 * clics simultáneos.
 */
const ORIGIN = 'http://localhost:5173';

function appWith(identity: Partial<GoogleIdentity>) {
  return createApp({
    jwtSecret: INTEGRATION_JWT_SECRET,
    corsOrigins: [ORIGIN],
    googleVerifier: async () => ({
      sub: 'g-int-1',
      email: 'int.google@gmail.com',
      emailVerified: true,
      name: 'Int Google',
      ...identity,
    }),
  });
}

const post = (app: ReturnType<typeof createApp>) =>
  request(app).post('/api/auth/google').set('Origin', ORIGIN).send({ credential: 'credencial-de-prueba-suficientemente-larga' });

describeIntegration('Login con Google (SCRUM-14, Postgres real)', () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('crea la cuenta sin contraseña y la segunda vez entra a la misma', async () => {
    const app = appWith({});
    const first = await post(app);
    const second = await post(app);

    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.data.user.id).toBe(first.body.data.user.id);
    const row = await prisma.user.findUniqueOrThrow({ where: { email: 'int.google@gmail.com' } });
    expect(row.passwordHash).toBeNull();
    expect(row.googleSub).toBe('g-int-1');
  });

  it('une una cuenta existente por correo: desactiva la contraseña y marca el corte de sesiones', async () => {
    const existing = await prisma.user.create({
      data: { email: 'int.google@gmail.com', passwordHash: 'hash-previo', nombre: 'Previo' },
    });

    const res = await post(appWith({ email: 'INT.Google@gmail.com' }));

    expect(res.status).toBe(200);
    expect(res.body.data.user.id).toBe(existing.id);
    const row = await prisma.user.findUniqueOrThrow({ where: { id: existing.id } });
    expect(row.passwordHash).toBeNull();
    expect(row.googleSub).toBe('g-int-1');
    expect(row.sessionsValidAfter).toBeInstanceOf(Date);
    expect(await prisma.user.count()).toBe(1);
  });

  it('clics simultáneos con una cuenta nueva no duplican usuarios (índice único de googleSub)', async () => {
    const app = appWith({});
    const results = await Promise.all([post(app), post(app), post(app)]);

    expect(results.every((r) => r.status === 200 || r.status === 201)).toBe(true);
    expect(new Set(results.map((r) => r.body.data.user.id)).size).toBe(1);
    expect(await prisma.user.count()).toBe(1);
  });

  it('la base rechaza dos usuarios con el mismo googleSub', async () => {
    await prisma.user.create({ data: { email: 'a@gmail.com', nombre: 'A', googleSub: 'dup' } });
    await expect(prisma.user.create({ data: { email: 'b@gmail.com', nombre: 'B', googleSub: 'dup' } })).rejects.toMatchObject({
      code: 'P2002',
    });
  });
});
