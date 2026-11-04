import request from 'supertest';
import { clock } from '../../src/utils/clock';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-93 contra Postgres real: horizonte de 1 año para `startAt` al crear y
 * para `from` de la ocupación (AC-1..AC-4, AC-6). Años extremos → 400, nunca
 * 500 ni filas; los partidos existentes fuera del horizonte se leen y cancelan.
 * Verificado en PG16 local; PG17 lo confirma el CI del runner.
 */
const NOW = new Date('2026-11-04T15:00:00.000Z'); // 12:00 en Chile, hoy = 2026-11-04
const DAY_MS = 86_400_000;
const at = (ms: number): string => new Date(NOW.getTime() + ms).toISOString();

describeIntegration('Horizonte de fechas (SCRUM-93, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeEach(async () => {
    jest.spyOn(clock, 'now').mockReturnValue(NOW);
    await resetDatabase();
    world = await seedWorld();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function propose(startAt: string, endAt: string): request.Test {
    return request(app)
      .post('/api/matches')
      .set('Authorization', bearerFor(world.proposer))
      .send({
        sport: 'futbol',
        venueId: world.venueId,
        startAt,
        endAt,
        proposerTeamId: world.proposerTeamId,
        rivalTeamId: world.rivalTeamId,
      });
  }

  function occupancy(from: string): request.Test {
    return request(app)
      .get(`/api/venues/${world.venueId}/occupancy?from=${from}&days=14`)
      .set('Authorization', bearerFor(world.rivalPlayer));
  }

  it.each(['0001-01-01', '9999-12-31', '2025-11-03', '2027-11-05'])(
    'AC-1/AC-2/AC-6: occupancy from=%s → 400 errors[from], sin 500',
    async (from) => {
      const res = await occupancy(from);
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'from', message: 'from debe estar dentro de 1 año desde hoy' }]);
    },
  );

  it.each(['2025-11-04', '2027-11-04'])('AC-3: occupancy from=%s (límite inclusivo) → 200', async (from) => {
    const res = await occupancy(from);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ from, days: 14, blocks: [] });
  });

  it('AC-4: startAt = now + 365 d → 201 y persiste; + 365 d + 1 min → 400 sin filas', async () => {
    const ok = await propose(at(365 * DAY_MS), at(365 * DAY_MS + 3_600_000));
    expect(ok.status).toBe(201);
    expect(await prisma.match.count()).toBe(1);

    const late = await propose(at(365 * DAY_MS + 60_000), at(365 * DAY_MS + 60_000 + 3_600_000));
    expect(late.status).toBe(400);
    expect(late.body.errors).toEqual([{ field: 'startAt', message: 'startAt no puede superar 1 año desde hoy' }]);
    expect(await prisma.match.count()).toBe(1);
  });

  it.each([
    ['9999-12-31T22:00:00.000Z', '9999-12-31T23:00:00.000Z'],
    ['9999-12-31T23:30:00Z', '+010000-01-01T00:30:00Z'],
    ['+275760-09-13T00:00:00.000Z', '+275760-09-13T01:00:00.000Z'],
  ])('AC-6: POST startAt=%s → 400 sin filas, nunca 201 ni 500', async (startAt, endAt) => {
    const res = await propose(startAt, endAt);
    expect(res.status).toBe(400);
    expect(await prisma.match.count()).toBe(0);
  });

  it('partido existente fuera del horizonte: detalle 200, en ocupación no aplica, cancelar 204', async () => {
    const far = new Date('2035-06-01T18:00:00.000Z');
    const id = await insertMatch(world, { status: 'confirmado', startAt: far, endAt: new Date(far.getTime() + 3_600_000) });

    const detail = await request(app).get(`/api/matches/${id}`).set('Authorization', bearerFor(world.proposer));
    expect(detail.status).toBe(200);
    expect(detail.body.data.startAt).toBe(far.toISOString());

    const cancel = await request(app).delete(`/api/matches/${id}`).set('Authorization', bearerFor(world.proposer));
    expect(cancel.status).toBe(204);
    expect((await prisma.match.findUniqueOrThrow({ where: { id } })).status).toBe('cancelado');
  });
});
