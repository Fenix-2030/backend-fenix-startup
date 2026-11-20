import request from 'supertest';
import {
  bearer,
  createTestApp,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import { __resetMockPrisma, __storedMatchById, prisma as mockPrisma } from '../../helpers/prismaMock';
import { clock } from '../../../src/utils/clock';

type Action = 'accept' | 'reject';

const EXPIRED_MESSAGE = 'El partido ya no se puede responder porque su fecha pasó';
const TARGET: Record<Action, string> = { accept: 'confirmado', reject: 'rechazado' };
const START = new Date('2030-01-15T18:00:00.000Z');
const ms = (offset: number): Date => new Date(START.getTime() + offset);

/**
 * SCRUM-95 (match-path): no se acepta ni rechaza un desafío cuya fecha ya pasó.
 * El reloj se fija con `jest.spyOn(clock, 'now')` para probar el límite exacto.
 */
describe('POST /api/matches/:id/accept|reject — desafío vencido (SCRUM-95)', () => {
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

  function respond(user: TestUser, matchId: string, action: Action): request.Test {
    return request(app).post(`/api/matches/${matchId}/${action}`).set('Authorization', bearer(user));
  }

  function freezeAt(now: Date): void {
    jest.spyOn(clock, 'now').mockReturnValue(now);
  }

  describe.each(['accept', 'reject'] as Action[])('%s', (action) => {
    it('AC-1: fecha pasada (now > startAt) → 409 con el mensaje exacto y sin cambios', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      freezeAt(ms(24 * 3600_000));

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'error', message: EXPIRED_MESSAGE });
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('AC-4: límite exacto (startAt == now) → 409, sin cambios', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      freezeAt(ms(0));

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(409);
      expect(res.body.message).toBe(EXPIRED_MESSAGE);
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('AC-4: 1 ms antes de startAt → 200 (la fecha futura sigue funcionando)', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      freezeAt(ms(-1));

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe(TARGET[action]);
      expect(__storedMatchById(match.id)?.status).toBe(TARGET[action]);
    });

    it('AC-2: startAt > now va en el MISMO updateMany condicional (sin TOCTOU)', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      const now = ms(-60_000);
      freezeAt(now);
      const spy = jest.spyOn(mockPrisma.match, 'updateMany');

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      const where = spy.mock.calls[0][0].where as Record<string, unknown>;
      expect(where).toMatchObject({ id: match.id, status: 'propuesto', startAt: { gt: now } });
    });

    it('AC-2: el instante se toma DESPUÉS de los locks — si la fecha pasa mientras espera → 409', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      // Al llegar la petición el partido es futuro; mientras la transacción
      // espera el lock FOR SHARE de los equipos, el reloj alcanza startAt.
      const now = jest.spyOn(clock, 'now').mockReturnValue(ms(-1));
      const originalQueryRaw = mockPrisma.$queryRaw.bind(mockPrisma);
      jest.spyOn(mockPrisma, '$queryRaw').mockImplementation(async (query) => {
        now.mockReturnValue(ms(0));
        return originalQueryRaw(query);
      });

      const res = await respond(actors.rivalCaptain, match.id, action);

      expect(res.status).toBe(409);
      expect(res.body.message).toBe(EXPIRED_MESSAGE);
      expect(__storedMatchById(match.id)?.status).toBe('propuesto');
    });

    it('orden de errores: 404 para un ajeno aunque la fecha haya pasado', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      freezeAt(ms(1));

      const res = await respond(actors.outsider, match.id, action);

      expect(res.status).toBe(404);
      expect(res.body.message).toBe('Partido no encontrado');
    });

    it('orden de errores: 404 si el partido no existe', async () => {
      freezeAt(ms(1));

      const res = await respond(actors.rivalCaptain, 'c0000000000000000000000000', action);

      expect(res.status).toBe(404);
    });

    it.each([
      ['el owner', 'proposer'],
      ['un jugador del rival', 'rivalPlayer'],
    ] as const)('orden de errores: 403 para %s antes que el 409 de fecha', async (_label, who) => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      freezeAt(ms(1));

      const res = await respond(actors[who], match.id, action);

      expect(res.status).toBe(403);
      expect(res.body.message).toBe('Solo el capitán del equipo rival puede aceptar o rechazar');
    });

    it.each(['confirmado', 'rechazado', 'cancelado'])(
      'ya no pendiente (%s) y vencido → el 409 actual de "no pendiente"',
      async (status) => {
        const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START, status });
        freezeAt(ms(1));

        const res = await respond(actors.rivalCaptain, match.id, action);

        expect(res.status).toBe(409);
        expect(res.body.message).toBe('El partido ya no está pendiente de respuesta');
        expect(__storedMatchById(match.id)?.status).toBe(status);
      },
    );
  });

  describe('AC-3: viewer.canAccept/canReject del capitán rival', () => {
    it.each([
      ['1 ms antes (futuro)', -1, true],
      ['límite exacto (startAt == now)', 0, false],
      ['fecha pasada', 3600_000, false],
    ])('%s → canAccept/canReject = %s (GET detalle y listado)', async (_label, offset, expected) => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: START });
      freezeAt(ms(offset));

      const detail = await request(app).get(`/api/matches/${match.id}`).set('Authorization', bearer(actors.rivalCaptain));
      const list = await request(app).get('/api/matches').set('Authorization', bearer(actors.rivalCaptain));

      expect(detail.status).toBe(200);
      expect(detail.body.data.viewer).toMatchObject({ canAccept: expected, canReject: expected });
      expect(list.status).toBe(200);
      const item = (list.body.data.matches as Array<{ id: string; viewer: Record<string, boolean> }>).find(
        (m) => m.id === match.id,
      );
      expect(item?.viewer).toMatchObject({ canAccept: expected, canReject: expected });
    });
  });
});
