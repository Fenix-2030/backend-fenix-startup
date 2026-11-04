import request from 'supertest';
import { TX_MAX_WAIT_MS, TX_TIMEOUT_MS } from '../../../src/config/transactions';
import {
  bearer,
  createTestApp,
  proposalBody,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
  freezeMatchesClock,
} from '../../helpers/matchesTestUtils';
import {
  __rawLockLog,
  __resetMockPrisma,
  __seedTeamMember,
  __storedMatchById,
  __storedMatches,
  __storedTeamById,
  __storedTeamMembers,
  __lockTimeoutSets,
  __transactionOptions,
  prisma as mockPrisma,
} from '../../helpers/prismaMock';
import { SELF_PROPOSAL_MESSAGE } from '../../../src/modules/matches/service';
import { SERVICE_BUSY_MESSAGE } from '../../../src/utils/prismaErrors';

const TX_OPTS = { maxWait: TX_MAX_WAIT_MS, timeout: TX_TIMEOUT_MS };

/**
 * SCRUM-43: re-chequeos BAJO LOCK en create y accept/reject. El mock es
 * single-thread, así que la "carrera" se simula mutando el store justo al
 * abrir la transacción (después de los pre-chequeos). Las carreras reales
 * viven en tests/integration/teams.archive.int.test.ts.
 */
describe('SCRUM-43: locks de equipos en partidos', () => {
  // SCRUM-93: startAt ≤ now + 365 d; las fechas fijas de 2030 requieren un reloj fijo.
  beforeEach(() => {
    freezeMatchesClock();
  });
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  /** Ejecuta `mutate` al abrir la próxima transacción (tras los pre-chequeos). */
  function onNextTransaction(mutate: () => void): void {
    const original = mockPrisma.$transaction.bind(mockPrisma);
    jest.spyOn(mockPrisma, '$transaction').mockImplementationOnce(async (fn, options) => {
      mutate();
      return original(fn, options);
    });
  }

  function propose(): request.Test {
    return request(app).post('/api/matches').set('Authorization', bearer(actors.proposer)).send(proposalBody(scenario));
  }

  describe('POST /api/matches', () => {
    it('bloquea ambos equipos (FOR SHARE) y luego mi membresía en el rival, con maxWait/timeout explícitos', async () => {
      const res = await propose();

      expect(res.status).toBe(201);
      expect(__rawLockLog()).toEqual(['team:share', 'member:share']);
      expect(__transactionOptions()).toEqual([TX_OPTS]);
      // Cada transacción acota la espera de locks (review SCRUM-43).
      expect(__lockTimeoutSets()).toBe(__transactionOptions().length);
    });

    it.each([
      ['proponente', () => scenario.proposerTeamId],
      ['rival', () => scenario.rivalTeamId],
    ])('equipo %s archivado en carrera → 404 y no se crea nada', async (_label, teamIdOf) => {
      onNextTransaction(() => {
        const team = __storedTeamById(teamIdOf());
        if (team) team.archived = true;
      });

      const res = await propose();

      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
      expect(__storedMatches()).toHaveLength(0);
    });

    it('me hacen capitán del rival en carrera → 400 autopropuesta (re-chequeo bajo lock)', async () => {
      onNextTransaction(() => {
        // R deja la capitanía y U pasa a ser capitán de B.
        const rivalCaptain = __storedTeamMembers().find(
          (m) => m.teamId === scenario.rivalTeamId && m.userId === actors.rivalCaptain.id,
        );
        if (rivalCaptain) rivalCaptain.role = 'jugador';
        __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposer.id, role: 'capitan' });
      });

      const res = await propose();

      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([
        { field: 'rivalTeamId', message: SELF_PROPOSAL_MESSAGE },
      ]);
      expect(__storedMatches()).toHaveLength(0);
    });

    it('ser jugador (no capitán) del rival bajo lock no impide proponer', async () => {
      __seedTeamMember({ teamId: scenario.rivalTeamId, userId: actors.proposer.id, role: 'jugador' });

      const res = await propose();

      expect(res.status).toBe(201);
    });
  });

  describe('POST /api/matches/:id/accept|reject', () => {
    it.each(['accept', 'reject'])('%s: bloquea ambos equipos antes de escribir, con maxWait/timeout', async (action) => {
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const res = await request(app)
        .post(`/api/matches/${match.id}/${action}`)
        .set('Authorization', bearer(actors.rivalCaptain));

      expect(res.status).toBe(200);
      expect(__rawLockLog()).toEqual(['team:share']);
      expect(__transactionOptions()).toEqual([TX_OPTS]);
      // Cada transacción acota la espera de locks (review SCRUM-43).
      expect(__lockTimeoutSets()).toBe(__transactionOptions().length);
    });

    it.each(['accept', 'reject'])('%s: equipo archivado en carrera (visto bajo lock) → 409 sin escribir', async (action) => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      const updateMany = jest.spyOn(mockPrisma.match, 'updateMany');
      onNextTransaction(() => {
        const team = __storedTeamById(scenario.proposerTeamId);
        if (team) team.archived = true;
      });

      const res = await request(app)
        .post(`/api/matches/${match.id}/${action}`)
        .set('Authorization', bearer(actors.rivalCaptain));

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('Uno de los equipos está archivado');
      expect(updateMany).not.toHaveBeenCalled();
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('accept tras un archivado que ya canceló el partido → 409 "ya no está pendiente"', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      onNextTransaction(() => {
        // Serial archive→accept: el archivado commiteó antes de que accept tome el lock.
        const team = __storedTeamById(scenario.proposerTeamId);
        if (team) team.archived = true;
        const stored = __storedMatches().find((m) => m.id === match.id);
        if (stored) stored.status = 'cancelado';
      });

      const res = await request(app)
        .post(`/api/matches/${match.id}/accept`)
        .set('Authorization', bearer(actors.rivalCaptain));

      expect(res.status).toBe(409);
      expect(res.body.message).toBe('El partido ya no está pendiente de respuesta');
      expect(__storedMatchById(match.id)?.status).toBe('cancelado');
    });

    it('P2028 en accept → 503', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id);
      jest
        .spyOn(mockPrisma, '$transaction')
        .mockRejectedValueOnce(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }));

      const res = await request(app)
        .post(`/api/matches/${match.id}/accept`)
        .set('Authorization', bearer(actors.rivalCaptain));

      expect(res.status).toBe(503);
      expect(res.body.message).toBe(SERVICE_BUSY_MESSAGE);
    });
  });
});
