import { Prisma } from '@prisma/client';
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

type Action = 'accept' | 'reject';

const EXPIRED_MESSAGE = 'El partido ya no se puede responder porque su fecha pasó';
const TARGET: Record<Action, string> = { accept: 'confirmado', reject: 'rechazado' };
const START = new Date('2030-01-15T18:00:00.000Z');
const at = (offset: number): Date => new Date(START.getTime() + offset);
const sleep = (msec: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, msec));

/**
 * SCRUM-95 (match-path): accept/reject de un desafío vencido contra
 * PostgreSQL REAL. El `startAt > now` vive en el UPDATE condicional; el
 * límite exacto se prueba fijando `clock.now()` y la carrera contra el paso
 * del tiempo con el reloj real y un lock de equipo retenido.
 */
describeIntegration('Desafío vencido: accept/reject (SCRUM-95, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeAll(async () => {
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

  function respond(matchId: string, action: Action, user = world.rivalCaptain): request.Test {
    return request(app).post(`/api/matches/${matchId}/${action}`).set('Authorization', bearerFor(user));
  }

  describe.each(['accept', 'reject'] as Action[])('%s', (action) => {
    it('AC-1: fecha pasada (reloj real) → 409 con el mensaje exacto y sin cambios en la base', async () => {
      const matchId = await insertMatch(world, { startAt: new Date(Date.now() - 24 * 3600_000) });

      const res = await respond(matchId, action);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: EXPIRED_MESSAGE });
      expect(await statusOf(matchId)).toBe('propuesto');
    });

    it('AC-4: límite exacto (startAt == now) → 409; la condición la evalúa Postgres', async () => {
      const matchId = await insertMatch(world, { startAt: START });
      jest.spyOn(clock, 'now').mockReturnValue(at(0));

      const res = await respond(matchId, action);

      expect(res.status).toBe(409);
      expect(res.body.message).toBe(EXPIRED_MESSAGE);
      expect(await statusOf(matchId)).toBe('propuesto');
    });

    it('AC-4: 1 ms antes de startAt → 200 y el estado queda escrito', async () => {
      const matchId = await insertMatch(world, { startAt: START });
      jest.spyOn(clock, 'now').mockReturnValue(at(-1));

      const res = await respond(matchId, action);

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe(TARGET[action]);
      expect(await statusOf(matchId)).toBe(TARGET[action]);
    });

    it('fecha futura (reloj real) → 200', async () => {
      const matchId = await insertMatch(world);

      const res = await respond(matchId, action);

      expect(res.status).toBe(200);
      expect(await statusOf(matchId)).toBe(TARGET[action]);
    });

    it('orden de errores en fecha pasada: 404 ajeno · 403 jugador del rival · 409 "no pendiente"', async () => {
      const past = new Date(Date.now() - 3600_000);
      const pending = await insertMatch(world, { startAt: past });
      // SCRUM-18: cada acción usa su propio bloque pasado para que los dos
      // confirmados sembrados (accept y reject) no choquen en la misma cancha.
      const confirmedStart = new Date(past.getTime() - (action === 'accept' ? 4 : 8) * 3600_000);
      const confirmed = await insertMatch(world, { startAt: confirmedStart, status: 'confirmado' });

      expect((await respond(pending, action, world.outsider)).status).toBe(404);
      expect((await respond(pending, action, world.rivalPlayer)).status).toBe(403);
      const notPending = await respond(confirmed, action);
      expect(notPending.status).toBe(409);
      expect(notPending.body.message).toBe('El partido ya no está pendiente de respuesta');
    });
  });

  it('AC-3: viewer del capitán rival en GET detalle — futuro true · límite exacto false', async () => {
    const matchId = await insertMatch(world, { startAt: START });
    const get = (): request.Test =>
      request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.rivalCaptain));

    jest.spyOn(clock, 'now').mockReturnValue(at(-1));
    expect((await get()).body.data.viewer).toMatchObject({ canAccept: true, canReject: true });

    jest.spyOn(clock, 'now').mockReturnValue(at(0));
    expect((await get()).body.data.viewer).toMatchObject({ canAccept: false, canReject: false });
  });

  /**
   * Carrera "aceptación vs paso del tiempo" (reloj real): un archivado en curso
   * retiene FOR UPDATE sobre el equipo rival; el accept llega ANTES de startAt
   * pero queda esperando el lock hasta DESPUÉS de startAt. Como el instante se
   * toma tras los locks y va en el mismo UPDATE, el partido no se confirma.
   */
  it.each([
    { label: 'startAt pasa durante la espera del lock → 409 y sigue propuesto', leadMs: 300, expected: 409 },
    { label: 'control: startAt lejano → 200 tras la espera', leadMs: 60_000, expected: 200 },
  ])('concurrencia: $label', async ({ leadMs, expected }) => {
    const startAt = new Date(Date.now() + leadMs);
    const matchId = await insertMatch(world, { startAt });
    let lockTaken!: () => void;
    const locked = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });

    const holder = prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Team" WHERE "id" = ${world.rivalTeamId} FOR UPDATE`);
      lockTaken();
      await sleep(900);
    }, { timeout: 10_000 });
    await locked;
    const sentAt = Date.now();
    expect(sentAt).toBeLessThan(startAt.getTime()); // llega ANTES de la fecha
    const pending = respond(matchId, 'accept').then((res) => res);

    await holder;
    const res = await pending;

    expect(Date.now() - sentAt).toBeGreaterThanOrEqual(600); // el accept esperó el lock
    expect(res.status).toBe(expected);
    if (expected === 409) {
      expect(res.body.message).toBe(EXPIRED_MESSAGE);
      expect(await statusOf(matchId)).toBe('propuesto');
    } else {
      expect(await statusOf(matchId)).toBe('confirmado');
    }
  });
});
