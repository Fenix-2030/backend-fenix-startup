import request from 'supertest';
import * as emitter from '../../src/modules/notifications/emitter';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-192 · notificaciones que cierran la épica, contra PostgreSQL REAL:
 * - TEAM_MEMBER_JOINED al aceptar una invitación por enlace (SCRUM-193).
 * - RESULT_PENDING / RESULT_DISPUTED / RESULT_CONFIRMED al cargar un resultado
 *   (SCRUM-197).
 * Por cada tipo: quién recibe, que el actor no recibe y que se revierte con el
 * evento si la notificación falla. Más las carreras que podrían abrir un ciclo
 * de locks nuevo por las FKs del INSERT en `notifications`.
 */
const HOUR = 3600_000;
const RACE_ITERATIONS = 15;

const PAST_SLOT_BASE_MS = Date.parse('2026-01-05T12:00:00.000Z');
let pastSlotSeq = 0;
function nextPastSlot(): Date {
  const slot = new Date(PAST_SLOT_BASE_MS + pastSlotSeq * 2 * HOUR);
  pastSlotSeq += 1;
  if (slot.getTime() + HOUR >= Date.now()) {
    throw new Error('se agotaron los bloques pasados de la suite');
  }
  return slot;
}

async function deadlocksSoFar(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`,
  );
  return Number(rows[0]?.n ?? 0);
}

interface Sent {
  userId: string;
  type: string;
  actorId: string | null;
  teamId: string | null;
  matchId: string | null;
}

async function sent(): Promise<Sent[]> {
  return prisma.notification.findMany({
    select: { userId: true, type: true, actorId: true, teamId: true, matchId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
}

describeIntegration('Notificaciones conectadas (SCRUM-192, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;

  beforeEach(async () => {
    jest.restoreAllMocks();
    await resetDatabase();
    app = createIntegrationApp();
    world = await seedWorld();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await resetDatabase();
  });

  describe('TEAM_MEMBER_JOINED (aceptar invitación)', () => {
    // Equipo B: capitán R + jugador J.
    const createLink = async (): Promise<string> => {
      const res = await request(app)
        .post(`/api/teams/${world.rivalTeamId}/invite-link`)
        .set('Authorization', bearerFor(world.rivalCaptain));
      expect(res.status).toBe(200);
      return res.body.data.token as string;
    };
    const accept = (token: string, user: IntUser): request.Test =>
      request(app).post(`/api/invites/${token}/accept`).set('Authorization', bearerFor(user));

    it('alta real → una al capitán (actor = quien entró, con el equipo); quien entra no recibe; reintento no duplica', async () => {
      const token = await createLink();
      expect((await accept(token, world.outsider)).body.data).toEqual({ teamId: world.rivalTeamId, alreadyMember: false });
      expect((await accept(token, world.outsider)).body.data.alreadyMember).toBe(true);
      expect((await accept(token, world.rivalPlayer)).body.data.alreadyMember).toBe(true);
      expect(await sent()).toEqual([
        {
          userId: world.rivalCaptain.id,
          type: 'TEAM_MEMBER_JOINED',
          actorId: world.outsider.id,
          teamId: world.rivalTeamId,
          matchId: null,
        },
      ]);
      const row = await prisma.notification.findFirstOrThrow({});
      expect(row.category).toBe('equipo');
      // Lo ve el capitán con el shape del contrato.
      const list = await request(app).get('/api/notifications').set('Authorization', bearerFor(world.rivalCaptain));
      expect(list.body.data.items[0]).toMatchObject({
        type: 'TEAM_MEMBER_JOINED',
        category: 'equipo',
        actor: { name: expect.any(String) },
        team: { id: world.rivalTeamId, name: 'B' },
        match: null,
      });
    });

    it('va al capitán ACTUAL (tras una transferencia)', async () => {
      const token = await createLink();
      const transfer = await request(app)
        .patch(`/api/teams/${world.rivalTeamId}/members/${world.rivalPlayer.id}`)
        .set('Authorization', bearerFor(world.rivalCaptain))
        .send({ role: 'capitan' });
      expect(transfer.status).toBeLessThan(300);
      await accept(token, world.outsider);
      expect((await sent()).map((n) => n.userId)).toEqual([world.rivalPlayer.id]);
    });

    it('addMember manual del capitán NO notifica (el capitán es quien agrega)', async () => {
      const res = await request(app)
        .post(`/api/teams/${world.rivalTeamId}/members`)
        .set('Authorization', bearerFor(world.rivalCaptain))
        .send({ email: world.outsider.email });
      expect(res.status).toBe(201);
      expect(await prisma.notification.count()).toBe(0);
    });

    it('si la notificación falla, se revierte el alta (500, sin membresía ni aviso); el reintento entra', async () => {
      const token = await createLink();
      const boom = jest.spyOn(emitter, 'notify').mockRejectedValueOnce(new Error('boom'));
      expect((await accept(token, world.outsider)).status).toBe(500);
      expect(boom).toHaveBeenCalledTimes(1);
      expect(await prisma.teamMember.count({ where: { teamId: world.rivalTeamId, userId: world.outsider.id } })).toBe(0);
      expect(await prisma.notification.count()).toBe(0);
      expect((await accept(token, world.outsider)).body.data.alreadyMember).toBe(false);
      expect(await prisma.notification.count()).toBe(1);
    });

    it(`archivar ‖ aceptar ‖ transferir capitanía (${RACE_ITERATIONS} iteraciones): sin 5xx ni deadlock; aviso ⇔ alta`, async () => {
      const deadlocksBefore = await deadlocksSoFar();
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        await resetDatabase();
        world = await seedWorld();
        const token = await createLink();
        const [accepted, transferred] = await Promise.all([
          accept(token, world.outsider),
          request(app)
            .patch(`/api/teams/${world.rivalTeamId}/members/${world.rivalPlayer.id}`)
            .set('Authorization', bearerFor(world.rivalCaptain))
            .send({ role: 'capitan' }),
          i % 2 === 0
            ? request(app).delete(`/api/teams/${world.rivalTeamId}`).set('Authorization', bearerFor(world.rivalCaptain))
            : Promise.resolve(null),
        ]);
        expect(accepted.status).toBeLessThan(500);
        expect(transferred.status).toBeLessThan(500);
        const joined = (await prisma.teamMember.count({ where: { teamId: world.rivalTeamId, userId: world.outsider.id } })) === 1;
        const notes = await sent();
        expect(notes).toHaveLength(joined ? 1 : 0);
        if (joined) {
          // El destinatario es quien era capitán al momento del alta (serializado con la transferencia).
          expect([world.rivalCaptain.id, world.rivalPlayer.id]).toContain(notes[0].userId);
          expect(notes[0].actorId).toBe(world.outsider.id);
        }
      }
      expect(await deadlocksSoFar()).toBe(deadlocksBefore);
    });
  });

  describe('RESULT_* (cierre del partido)', () => {
    const finished = (): Promise<string> => insertMatch(world, { status: 'confirmado', startAt: nextPastSlot() });
    const put = (user: IntUser, matchId: string, body: object): request.Test =>
      request(app).put(`/api/matches/${matchId}/result`).set('Authorization', bearerFor(user)).send(body);

    it('primer reporte → RESULT_PENDING al capitán rival; corrección sin respuesta no repite; actor sin aviso', async () => {
      const matchId = await finished();
      expect((await put(world.proposer, matchId, { home: 2, away: 1 })).status).toBe(200);
      expect((await put(world.proposer, matchId, { home: 3, away: 1 })).status).toBe(200);
      expect(await sent()).toEqual([
        { userId: world.rivalCaptain.id, type: 'RESULT_PENDING', actorId: world.proposer.id, teamId: null, matchId },
      ]);
      const list = await request(app).get('/api/notifications').set('Authorization', bearerFor(world.rivalCaptain));
      expect(list.body.data.items[0]).toMatchObject({
        type: 'RESULT_PENDING',
        category: 'partidos',
        team: null,
        match: { id: matchId, homeTeamName: 'A', awayTeamName: 'B' },
      });
    });

    it('distintos → RESULT_DISPUTED al otro; coinciden → RESULT_CONFIRMED al otro; nunca al que reporta', async () => {
      const matchId = await finished();
      await put(world.rivalCaptain, matchId, { home: 0, away: 1 });
      expect((await put(world.proposer, matchId, { home: 1, away: 1 })).body.data.closure.status).toBe('DISPUTED');
      expect((await put(world.rivalCaptain, matchId, { home: 1, away: 1 })).body.data.closure.status).toBe('PLAYED');
      expect((await sent()).map(({ userId, type, actorId }) => ({ userId, type, actorId }))).toEqual([
        { userId: world.proposer.id, type: 'RESULT_PENDING', actorId: world.rivalCaptain.id },
        { userId: world.rivalCaptain.id, type: 'RESULT_DISPUTED', actorId: world.proposer.id },
        { userId: world.proposer.id, type: 'RESULT_CONFIRMED', actorId: world.rivalCaptain.id },
      ]);
    });

    it('cierre como "no se jugó" → sin RESULT_CONFIRMED', async () => {
      const matchId = await finished();
      await put(world.proposer, matchId, { notPlayed: true });
      expect((await put(world.rivalCaptain, matchId, { notPlayed: true })).body.data.closure.status).toBe('NOT_PLAYED');
      expect((await sent()).map((n) => n.type)).toEqual(['RESULT_PENDING']);
    });

    it('va al capitán ACTUAL del rival (transferido antes del reporte)', async () => {
      const matchId = await finished();
      await prisma.teamMember.updateMany({ where: { teamId: world.rivalTeamId, userId: world.rivalCaptain.id }, data: { role: 'jugador' } });
      await prisma.teamMember.updateMany({ where: { teamId: world.rivalTeamId, userId: world.rivalPlayer.id }, data: { role: 'capitan' } });
      await put(world.proposer, matchId, { home: 0, away: 0 });
      expect((await sent()).map((n) => n.userId)).toEqual([world.rivalPlayer.id]);
    });

    it('si la notificación falla, se revierte el reporte y el cierre (500, nada escrito)', async () => {
      const matchId = await finished();
      const boom = jest.spyOn(emitter, 'notifyTeamCaptain').mockRejectedValue(new Error('boom'));
      // RESULT_PENDING
      expect((await put(world.proposer, matchId, { home: 1, away: 0 })).status).toBe(500);
      expect(await prisma.matchResultReport.count({ where: { matchId } })).toBe(0);
      // RESULT_DISPUTED y RESULT_CONFIRMED: con el reporte del rival ya guardado.
      boom.mockRestore();
      await put(world.rivalCaptain, matchId, { home: 1, away: 0 });
      const before = await prisma.notification.count();
      const boom2 = jest.spyOn(emitter, 'notifyTeamCaptain').mockRejectedValue(new Error('boom'));
      expect((await put(world.proposer, matchId, { home: 2, away: 0 })).status).toBe(500);
      expect((await put(world.proposer, matchId, { home: 1, away: 0 })).status).toBe(500);
      expect(boom2).toHaveBeenCalledTimes(2);
      expect(await prisma.matchResultReport.count({ where: { matchId } })).toBe(1);
      expect((await prisma.match.findUniqueOrThrow({ where: { id: matchId } })).closureStatus).toBeNull();
      expect(await prisma.notification.count()).toBe(before);
    });

    it('no toma locks de Team: con los dos equipos en FOR UPDATE de otra transacción, reportar y cerrar no espera', async () => {
      const matchId = await finished();
      let ready!: () => void;
      const taken = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$queryRawUnsafe(
            `SELECT "id" FROM "Team" WHERE "id" IN ($1, $2) ORDER BY "id" FOR UPDATE`,
            world.proposerTeamId,
            world.rivalTeamId,
          );
          ready();
          await released;
        },
        { timeout: 20_000 },
      );
      await taken;
      try {
        expect((await put(world.proposer, matchId, { home: 1, away: 0 })).status).toBe(200);
        expect((await put(world.rivalCaptain, matchId, { home: 0, away: 0 })).status).toBe(200);
        expect((await put(world.rivalCaptain, matchId, { home: 1, away: 0 })).body.data.closure.status).toBe('PLAYED');
      } finally {
        release();
        await holder;
      }
      expect((await sent()).map((n) => n.type)).toEqual(['RESULT_PENDING', 'RESULT_DISPUTED', 'RESULT_CONFIRMED']);
    });

    it(`reportar ‖ archivar el propio equipo, mismo capitán (${RACE_ITERATIONS} iteraciones): sin 5xx ni deadlock`, async () => {
      const deadlocksBefore = await deadlocksSoFar();
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        const matchId = await finished();
        if (i % 2 === 1) {
          await put(world.rivalCaptain, matchId, { home: 1, away: 0 }); // el siguiente cierra o disputa
        }
        const [reported, archived] = await Promise.all([
          put(world.proposer, matchId, { home: 1, away: i % 4 === 1 ? 0 : 2 }),
          request(app).delete(`/api/teams/${world.proposerTeamId}`).set('Authorization', bearerFor(world.proposer)),
        ]);
        expect(reported.status).toBe(200);
        expect(archived.status).toBe(204);
        await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: false } });
      }
      expect(await deadlocksSoFar()).toBe(deadlocksBefore);
    });

    it(`reportes simultáneos de los dos capitanes (${RACE_ITERATIONS} iteraciones): avisos coherentes con el estado final`, async () => {
      const deadlocksBefore = await deadlocksSoFar();
      for (let i = 0; i < RACE_ITERATIONS; i += 1) {
        const matchId = await finished();
        const same = i % 2 === 0;
        const [a, b] = await Promise.all([
          put(world.proposer, matchId, { home: 2, away: 1 }),
          put(world.rivalCaptain, matchId, same ? { home: 2, away: 1 } : { home: 1, away: 2 }),
        ]);
        expect([a.status, b.status]).toEqual([200, 200]);
        const notes = await prisma.notification.findMany({ where: { matchId }, orderBy: { createdAt: 'asc' } });
        // Serial: el primero avisa PENDING al otro; el segundo, CONFIRMED o DISPUTED al primero.
        expect(notes.map((n) => n.type)).toEqual(['RESULT_PENDING', same ? 'RESULT_CONFIRMED' : 'RESULT_DISPUTED']);
        expect(notes[0].userId).toBe(notes[1].actorId);
        expect(notes[1].userId).toBe(notes[0].actorId);
        expect(notes.every((n) => n.userId !== n.actorId)).toBe(true);
      }
      expect(await deadlocksSoFar()).toBe(deadlocksBefore);
    });
  });
});
