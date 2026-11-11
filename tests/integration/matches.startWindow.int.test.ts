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
  statusOf,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-166 contra Postgres real: `POST /api/matches` exige que `startAt` caiga
 * entre las 08:00 y las 23:00 (hora de Chile). Un 400 no crea filas; 23:00 + 120
 * min cruza la medianoche y se guarda/serializa con esos instantes. Lo existente
 * fuera de la ventana no se toca (AC-9). El mensaje va literal: es el contrato.
 */
const WINDOW_ERROR = 'El partido debe empezar entre las 08:00 y las 23:00 (hora de Chile)';
const NOW = new Date('2027-06-01T16:00:00.000Z'); // 12:00 en Chile (−04)

describeIntegration('Ventana de inicio 08:00–23:00 hora de Chile (SCRUM-166, Postgres real)', () => {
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

  function propose(startAt: string, minutes: number): request.Test {
    const endAt = new Date(Date.parse(startAt) + minutes * 60_000).toISOString();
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

  it('AC-6/AC-10: 23:00 en Chile + 120 min (cruza la medianoche) → 201, fila guardada con esos instantes', async () => {
    const res = await propose('2027-07-02T03:00:00.000Z', 120);

    expect(res.status).toBe(201);
    expect(res.body.data.startAt).toBe('2027-07-02T03:00:00.000Z');
    expect(res.body.data.endAt).toBe('2027-07-02T05:00:00.000Z');
    const row = await prisma.match.findUnique({ where: { id: res.body.data.id as string } });
    expect(row?.startAt.toISOString()).toBe('2027-07-02T03:00:00.000Z');
    expect(row?.endAt.toISOString()).toBe('2027-07-02T05:00:00.000Z');
  });

  it('AC-1: 08:00 en Chile (invierno) + 90 min → 201', async () => {
    expect((await propose('2027-07-01T12:00:00.000Z', 90)).status).toBe(201);
  });

  it.each([
    ['23:30', '2027-07-02T03:30:00.000Z'],
    ['07:30', '2027-07-01T11:30:00.000Z'],
    ['00:00', '2027-07-02T04:00:00.000Z'],
  ])('AC-2/AC-3/AC-10: %s en Chile → 400 con el error de ventana y sin fila nueva', async (_label, startAt) => {
    const before = await prisma.match.count();

    const res = await propose(startAt, 90);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      status: 'error',
      message: 'Datos de partido inválidos',
      errors: [{ field: 'startAt', message: WINDOW_ERROR }],
    });
    expect(await prisma.match.count()).toBe(before);
  });

  it('AC-9: un partido existente a las 03:00 en Chile se sigue aceptando (la regla solo aplica a crear)', async () => {
    const startAt = new Date('2027-07-01T07:00:00.000Z'); // 03:00 en Chile
    const matchId = await insertMatch(world, { startAt, endAt: new Date(startAt.getTime() + 3600_000) });

    const res = await request(app)
      .post(`/api/matches/${matchId}/accept`)
      .set('Authorization', bearerFor(world.rivalCaptain));

    expect(res.status).toBe(200);
    expect(await statusOf(matchId)).toBe('confirmado');
  });

  it('AC-9: PATCH /api/matches/:id sigue respondiendo 404 (no hay edición)', async () => {
    const matchId = await insertMatch(world);
    const res = await request(app)
      .patch(`/api/matches/${matchId}`)
      .set('Authorization', bearerFor(world.proposer))
      .send({ startAt: '2027-07-01T11:30:00.000Z' });
    expect(res.status).toBe(404);
  });
});
