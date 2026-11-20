import request from 'supertest';
import {
  bearer,
  createTestApp,
  proposalBody,
  seedProposalWorld,
  type ProposalActors,
  type ProposalScenario,
  freezeMatchesClock,
} from '../../helpers/matchesTestUtils';
import {
  __resetMockPrisma,
  __seedMatch,
  __seedVenue,
  __storedMatches,
  __storedMatchTeams,
} from '../../helpers/prismaMock';
import { SLOT_TAKEN_MESSAGE } from '../../../src/modules/matches/service';

/**
 * SCRUM-24 (R2, aviso temprano): proponer en un horario que se cruza con un
 * partido CONFIRMADO de la misma cancha → 409 sin crear nada. La garantía
 * real (constraint al aceptar) es SCRUM-18; acá se prueba el aviso.
 * Hora de Chile en verano = UTC−3: 19:00 CLST = 22:00Z.
 */
const AT = (hhmm: string): string => `2030-01-15T${hhmm}:00-03:00`;

describe('POST /api/matches — horario ocupado (SCRUM-24, AC-04/AC-05)', () => {
  // SCRUM-93: startAt ≤ now + 365 d; las fechas fijas de 2030 requieren un reloj fijo.
  beforeEach(() => {
    freezeMatchesClock();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  let app: ReturnType<typeof createTestApp>;
  let actors: ProposalActors;
  let scenario: ProposalScenario;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    ({ actors, scenario } = await seedProposalWorld());
  });

  function seedAt(venueId: string, status: string, start: string, end: string): void {
    __seedMatch({ venueId, ownerId: actors.outsider.id, status, startAt: new Date(start), endAt: new Date(end) });
  }

  function propose(start: string, end: string, overrides: Record<string, unknown> = {}): request.Test {
    return request(app)
      .post('/api/matches')
      .set('Authorization', bearer(actors.proposer))
      .send(proposalBody(scenario, { startAt: start, endAt: end, ...overrides }));
  }

  it('mensaje del contrato', () => {
    expect(SLOT_TAKEN_MESSAGE).toBe('La cancha ya tiene un partido confirmado en ese horario');
  });

  it.each([
    ['19:30–20:30 (cruce parcial al final)', AT('19:30'), AT('20:30')],
    ['18:30–19:30 (cruce parcial al inicio)', AT('18:30'), AT('19:30')],
    ['19:00–20:00 (mismo bloque)', AT('19:00'), AT('20:00')],
    ['18:30–20:30 (lo contiene)', AT('18:30'), AT('20:30')],
  ])('AC-04: confirmado 19:00–20:00 y se propone %s → 409 sin filas nuevas', async (_label, start, end) => {
    seedAt(scenario.venueId, 'confirmado', AT('19:00'), AT('20:00'));
    const before = { matches: __storedMatches().length, links: __storedMatchTeams().length };

    const res = await propose(start, end);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: SLOT_TAKEN_MESSAGE });
    expect(__storedMatches()).toHaveLength(before.matches);
    expect(__storedMatchTeams()).toHaveLength(before.links);
  });

  it('AC-04: un confirmado de 120 min que contiene a la propuesta de 60 → 409', async () => {
    seedAt(scenario.venueId, 'confirmado', AT('18:30'), AT('20:30'));
    const res = await propose(AT('19:00'), AT('20:00'));
    expect(res.status).toBe(409);
  });

  it('AC-04: bloques contiguos (20:00–21:00 y 18:00–19:00) no se cruzan → 201', async () => {
    seedAt(scenario.venueId, 'confirmado', AT('19:00'), AT('20:00'));

    expect((await propose(AT('20:00'), AT('21:00'))).status).toBe(201);
    expect((await propose(AT('18:00'), AT('19:00'))).status).toBe(201);
  });

  it('AC-04: confirmado en OTRA cancha a la misma hora → 201', async () => {
    const other = __seedVenue({ name: 'Otra', sports: ['futbol'], ownerId: actors.outsider.id });
    seedAt(other.id, 'confirmado', AT('19:00'), AT('20:00'));

    expect((await propose(AT('19:00'), AT('20:00'))).status).toBe(201);
  });

  it.each(['propuesto', 'rechazado', 'cancelado'])(
    'AC-05: un partido %s en el mismo horario no ocupa la cancha → 201',
    async (status) => {
      seedAt(scenario.venueId, status, AT('19:00'), AT('20:00'));

      const res = await propose(AT('19:00'), AT('20:00'));

      expect(res.status).toBe(201);
      expect(res.body.data.status).toBe('propuesto');
    },
  );

  it('legado: un confirmado con horario libre (19:10–19:50) igual ocupa → 409', async () => {
    seedAt(scenario.venueId, 'confirmado', AT('19:10'), AT('19:50'));
    expect((await propose(AT('19:00'), AT('20:00'))).status).toBe(409);
  });

  describe('orden de respuestas: 400 → 404 cancha → 404/403 equipos → 400 → 409', () => {
    beforeEach(() => {
      seedAt(scenario.venueId, 'confirmado', AT('19:00'), AT('20:00'));
    });

    it('400 de validación antes que el 409', async () => {
      const res = await propose(AT('19:15'), AT('20:15'));
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'startAt', message: expect.any(String) }]);
    });

    it('403 (no capitán) antes que el 409', async () => {
      const res = await request(app)
        .post('/api/matches')
        .set('Authorization', bearer(actors.proposerPlayer))
        .send(proposalBody(scenario, { startAt: AT('19:00'), endAt: AT('20:00') }));
      expect(res.status).toBe(403);
    });

    it('404 de equipo rival antes que el 409', async () => {
      const res = await propose(AT('19:00'), AT('20:00'), { rivalTeamId: 'no-existe' });
      expect(res.status).toBe(404);
    });

    it('400 de deporte antes que el 409', async () => {
      const res = await propose(AT('19:00'), AT('20:00'), { sport: 'basquetbol' });
      expect(res.status).toBe(400);
      expect(res.body.errors).toEqual([{ field: 'sport', message: expect.any(String) }]);
    });
  });

  it('sin sesión → 401 (no se consulta la ocupación)', async () => {
    const res = await request(app).post('/api/matches').send(proposalBody(scenario));
    expect(res.status).toBe(401);
  });
});
