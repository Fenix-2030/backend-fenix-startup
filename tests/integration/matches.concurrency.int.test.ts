import request from 'supertest';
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
 * AC-14 / AC-15 (SCRUM-39, match-path): carreras de transiciones contra
 * PostgreSQL REAL. Cada carrera dispara las dos operaciones con Promise.all
 * contra la app real (supertest + PrismaClient real) y se repite ITERATIONS
 * veces sobre partidos frescos. Las invariantes exigen que el resultado
 * corresponda a ALGUNA secuencia serial de las dos operaciones.
 */
const ITERATIONS = 20;

describeIntegration('Concurrencia de transiciones de partidos (SCRUM-39, AC-14/AC-15, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function accept(matchId: string): request.Test {
    return request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', bearerFor(world.rivalCaptain));
  }

  function reject(matchId: string): request.Test {
    return request(app).post(`/api/matches/${matchId}/reject`).set('Authorization', bearerFor(world.rivalCaptain));
  }

  function cancel(matchId: string): request.Test {
    return request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.proposer));
  }

  it(`AC-14: accept vs cancel (${ITERATIONS} iteraciones) → estado final = alguna secuencia serial`, async () => {
    const outcomes = { acceptFirst: 0, cancelFirst: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const matchId = await insertMatch(world);
      const [acc, can] = await Promise.all([accept(matchId), cancel(matchId)]);
      const final = await statusOf(matchId);

      // Serial accept→cancel: accept 200 (confirmado) + cancel 204 → cancelado.
      // Serial cancel→accept: cancel 204 (cancelado) + accept 409 → cancelado.
      expect(can.status).toBe(204);
      expect([200, 409]).toContain(acc.status);
      expect(final).toBe('cancelado');
      if (acc.status === 200) {
        // SCRUM-42: el 200 refleja el estado escrito por ESTA transición, aunque
        // el cancel concurrente termine después (serial accept→cancel).
        expect(acc.body.data.status).toBe('confirmado');
        outcomes.acceptFirst += 1;
      } else {
        expect(acc.body.message).toBe('El partido ya no está pendiente de respuesta');
        outcomes.cancelFirst += 1;
      }
    }
    expect(outcomes.acceptFirst + outcomes.cancelFirst).toBe(ITERATIONS);
    console.info(`[AC-14] accept→cancel: ${outcomes.acceptFirst} · cancel→accept: ${outcomes.cancelFirst}`);
  });

  it(`AC-15: accept vs reject (${ITERATIONS} iteraciones) → exactamente una 200, la otra 409; final = la ganadora`, async () => {
    const wins = { accept: 0, reject: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const matchId = await insertMatch(world);
      const [acc, rej] = await Promise.all([accept(matchId), reject(matchId)]);
      const final = await statusOf(matchId);

      const statuses = [acc.status, rej.status].sort();
      expect(statuses).toEqual([200, 409]);
      if (acc.status === 200) {
        expect(final).toBe('confirmado');
        expect(acc.body.data.status).toBe('confirmado');
        wins.accept += 1;
      } else {
        expect(final).toBe('rechazado');
        expect(rej.body.data.status).toBe('rechazado');
        wins.reject += 1;
      }
    }
    expect(wins.accept + wins.reject).toBe(ITERATIONS);
    console.info(`[AC-15] gana accept: ${wins.accept} · gana reject: ${wins.reject}`);
  });

  it(`extra: reject vs cancel (${ITERATIONS} iteraciones) → resultado serializable`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const matchId = await insertMatch(world);
      const [rej, can] = await Promise.all([reject(matchId), cancel(matchId)]);
      const final = await statusOf(matchId);

      // Serial reject→cancel: 200 + 409 → rechazado. Serial cancel→reject: 204 + 409 → cancelado.
      if (rej.status === 200) {
        expect(can.status).toBe(409);
        expect(final).toBe('rechazado');
      } else {
        expect(rej.status).toBe(409);
        expect(can.status).toBe(204);
        expect(final).toBe('cancelado');
      }
    }
  });

  it(`extra: accept vs accept (${ITERATIONS} iteraciones) → exactamente una 200`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const matchId = await insertMatch(world);
      const results = await Promise.all([accept(matchId), accept(matchId)]);

      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await statusOf(matchId)).toBe('confirmado');
    }
  });
});
