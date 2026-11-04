import request from 'supertest';
import {
  bearer,
  createTestApp,
  freezeMatchesClock,
  proposalBody,
  seedProposalWorld,
  seedSidedMatch,
  type ProposalActors,
  type ProposalScenario,
} from '../../helpers/matchesTestUtils';
import { __resetMockPrisma, __storedMatchById, __storedMatches } from '../../helpers/prismaMock';
import {
  BLOCK_DURATION_ERROR,
  END_AT_ERROR,
  START_AT_ERROR,
  START_AT_HORIZON_ERROR,
  validateCreateMatch,
} from '../../../src/modules/matches/validation';
import { DAY_MS, MAX_DATE_HORIZON_DAYS } from '../../../src/utils/validation';

/**
 * SCRUM-93 (DECISIÓN del founder 2026-11-04): `startAt` de un partido nuevo
 * ≤ now + 365 d (límite inclusivo, reloj inyectable). No aplica a partidos
 * ya existentes: leerlos, listarlos, responderlos y cancelarlos sigue igual.
 */
const NOW = new Date('2026-11-04T15:00:00.000Z'); // alineado a bloque (:00)
const at = (ms: number): string => new Date(NOW.getTime() + ms).toISOString();
const HORIZON_MS = 365 * DAY_MS;
const HOUR_MS = 3_600_000;

const BASE = {
  sport: 'futbol',
  venueId: 'venue-123',
  proposerTeamId: 'team-a',
  rivalTeamId: 'team-b',
};

describe('validateCreateMatch — horizonte de startAt (SCRUM-93)', () => {
  it('constantes y mensaje del contrato', () => {
    expect(MAX_DATE_HORIZON_DAYS).toBe(365);
    expect(START_AT_HORIZON_ERROR).toBe('startAt no puede superar 1 año desde hoy');
  });

  it('startAt exactamente en now + 365 d → válido (límite inclusivo)', () => {
    const { errors, value } = validateCreateMatch(
      { ...BASE, startAt: at(HORIZON_MS), endAt: at(HORIZON_MS + HOUR_MS) },
      NOW,
    );
    expect(errors).toEqual([]);
    expect(value?.startAt.toISOString()).toBe(at(HORIZON_MS));
  });

  it.each([
    ['now + 365 d + 1 min (fuera de bloque: gana el horizonte)', HORIZON_MS + 60_000],
    ['now + 365 d + 30 min (alineado a bloque)', HORIZON_MS + 30 * 60_000],
    ['now + 366 d', HORIZON_MS + DAY_MS],
  ])('%s → 400 en startAt con el mensaje del horizonte', (_desc, offset) => {
    const { errors, value } = validateCreateMatch({ ...BASE, startAt: at(offset), endAt: at(offset + HOUR_MS) }, NOW);
    expect(value).toBeNull();
    expect(errors).toEqual([{ field: 'startAt', message: START_AT_HORIZON_ERROR }]);
  });

  it('AC-5: con startAt válido se conservan los errores de endAt', () => {
    const start = at(30 * DAY_MS);
    expect(validateCreateMatch({ ...BASE, startAt: start, endAt: at(30 * DAY_MS - HOUR_MS) }, NOW).errors).toEqual([
      { field: 'endAt', message: END_AT_ERROR },
    ]);
    expect(validateCreateMatch({ ...BASE, startAt: start, endAt: at(30 * DAY_MS + 45 * 60_000) }, NOW).errors).toEqual([
      { field: 'endAt', message: BLOCK_DURATION_ERROR },
    ]);
  });

  it('AC-5: con startAt fuera del horizonte, los errores de endAt se siguen acumulando', () => {
    const { errors } = validateCreateMatch(
      { ...BASE, startAt: '9999-12-31T22:00:00.000Z', endAt: '9999-12-31T21:00:00.000Z' },
      NOW,
    );
    expect(errors).toEqual([
      { field: 'startAt', message: START_AT_HORIZON_ERROR },
      { field: 'endAt', message: END_AT_ERROR },
    ]);
  });

  it.each([
    ['9999-12-31T22:00:00.000Z', '9999-12-31T23:00:00.000Z', [{ field: 'startAt', message: START_AT_HORIZON_ERROR }]],
    [
      '9999-12-31T23:30:00Z',
      '+010000-01-01T00:30:00Z',
      [
        { field: 'startAt', message: START_AT_HORIZON_ERROR },
        { field: 'endAt', message: END_AT_ERROR },
      ],
    ],
    [
      '+275760-09-13T00:00:00.000Z',
      '+275760-09-13T01:00:00.000Z',
      [
        { field: 'startAt', message: START_AT_ERROR },
        { field: 'endAt', message: END_AT_ERROR },
      ],
    ],
  ])('año extremo startAt=%s → errores de validación', (startAt, endAt, expected) => {
    const { errors, value } = validateCreateMatch({ ...BASE, startAt, endAt }, NOW);
    expect(value).toBeNull();
    expect(errors).toEqual(expected);
  });
});

describe('POST /api/matches — horizonte de startAt y partidos existentes (SCRUM-93)', () => {
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    freezeMatchesClock(NOW);
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function propose(startAt: string, endAt: string): request.Test {
    return request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { startAt, endAt }));
  }

  it('AC-4: startAt exactamente en clock.now() + 365 d → 201', async () => {
    const res = await propose(at(HORIZON_MS), at(HORIZON_MS + HOUR_MS));
    expect(res.status).toBe(201);
    expect(res.body.data.startAt).toBe(at(HORIZON_MS));
  });

  it('AC-4: startAt en clock.now() + 365 d + 1 min → 400 errors[startAt] y sin filas', async () => {
    const res = await propose(at(HORIZON_MS + 60_000), at(HORIZON_MS + 60_000 + HOUR_MS));
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'startAt', message: START_AT_HORIZON_ERROR }]);
    expect(__storedMatches()).toHaveLength(0);
  });

  it.each([
    ['9999-12-31T22:00:00.000Z', '9999-12-31T23:00:00.000Z'],
    ['9999-12-31T23:30:00Z', '+010000-01-01T00:30:00Z'],
    ['+275760-09-13T00:00:00.000Z', '+275760-09-13T01:00:00.000Z'],
  ])('AC-6 (regresión): startAt=%s → 400, nunca 201 ni 500', async (startAt, endAt) => {
    const res = await propose(startAt, endAt);
    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ field: 'startAt' })]));
    expect(__storedMatches()).toHaveLength(0);
  });

  describe('partido existente fuera del horizonte (el tope no es retroactivo)', () => {
    const FAR = new Date('2035-06-01T18:00:00.000Z');

    it('GET detalle y listado → 200 con la fecha intacta', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: FAR });

      const detail = await request(app).get(`/api/matches/${match.id}`).set('Authorization', bearer(actors.proposer));
      expect(detail.status).toBe(200);
      expect(detail.body.data.startAt).toBe(FAR.toISOString());

      const list = await request(app).get('/api/matches').set('Authorization', bearer(actors.proposer));
      expect(list.status).toBe(200);
      expect(list.body.data.matches.map((m: { id: string }) => m.id)).toContain(match.id);
    });

    it('DELETE (cancelar) → 204 y queda cancelado', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: FAR });

      const res = await request(app).delete(`/api/matches/${match.id}`).set('Authorization', bearer(actors.proposer));
      expect(res.status).toBe(204);
      expect(__storedMatchById(match.id)?.status).toBe('cancelado');
    });

    it('el rival lo acepta → 200 confirmado', async () => {
      const match = seedSidedMatch(scenario, actors.proposer.id, { startAt: FAR });

      const res = await request(app)
        .post(`/api/matches/${match.id}/accept`)
        .set('Authorization', bearer(actors.rivalCaptain));
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe('confirmado');
    });
  });
});
