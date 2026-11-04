import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue } from '../../helpers/prismaMock';
import {
  OCCUPANCY_FROM_ERROR,
  OCCUPANCY_FROM_RANGE_ERROR,
  QUERY_INVALID_MESSAGE,
  validateOccupancyQuery,
} from '../../../src/modules/venues/validation';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-93 (DECISIÓN del founder 2026-11-04): `from` de la ocupación dentro de
 * [hoy − 365, hoy + 365], con "hoy" en America/Santiago y límites inclusivos.
 * Antes, años extremos (0001, 9999) llegaban al cálculo de la ventana.
 */
// 2026-11-05 01:30 UTC = 2026-11-04 22:30 en Chile (−03): hoy en Chile ≠ hoy en UTC.
const NOW = new Date('2026-11-05T01:30:00.000Z');
const TODAY_CL = '2026-11-04';
const MIN_FROM = '2025-11-04'; // hoy − 365 (2026 no es bisiesto)
const MAX_FROM = '2027-11-04'; // hoy + 365

const D = (iso: string): { year: number; month: number; day: number } => {
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day };
};

describe('validateOccupancyQuery — rango de from (SCRUM-93)', () => {
  it('mensaje del contrato', () => {
    expect(OCCUPANCY_FROM_RANGE_ERROR).toBe('from debe estar dentro de 1 año desde hoy');
  });

  it.each([MIN_FROM, TODAY_CL, MAX_FROM])('AC-3: from=%s (límite inclusivo) → válido', (from) => {
    expect(validateOccupancyQuery({ from }, NOW)).toEqual({ errors: [], value: { from: D(from), days: 7 } });
  });

  it('AC-3: sin from → hoy en Chile', () => {
    expect(validateOccupancyQuery({}, NOW).value?.from).toEqual(D(TODAY_CL));
  });

  it.each([
    ['2025-11-03', 'hoy − 366 (un día antes del límite)'],
    ['2027-11-05', 'hoy + 366 (un día después del límite)'],
    ['0001-01-01', 'año 0001'],
    ['9999-12-31', 'año 9999'],
  ])('AC-1/AC-2: from=%s (%s) → error de rango', (from) => {
    expect(validateOccupancyQuery({ from }, NOW)).toEqual({
      errors: [{ field: 'from', message: OCCUPANCY_FROM_RANGE_ERROR }],
      value: null,
    });
  });

  it('el límite se calcula con el día de Chile, no el de UTC', () => {
    // Con hoy = 2026-11-05 (UTC) el límite superior sería 2027-11-05; en Chile es 2027-11-04.
    expect(validateOccupancyQuery({ from: '2027-11-05' }, NOW).errors).toEqual([
      { field: 'from', message: OCCUPANCY_FROM_RANGE_ERROR },
    ]);
    // Una hora y media después ya es 05-11 en Chile → el mismo from pasa.
    expect(validateOccupancyQuery({ from: '2027-11-05' }, new Date('2026-11-05T03:00:00.000Z')).errors).toEqual([]);
  });

  it('0000-01-01 (año inexistente) sigue con el error de formato', () => {
    expect(validateOccupancyQuery({ from: '0000-01-01' }, NOW).errors).toEqual([
      { field: 'from', message: OCCUPANCY_FROM_ERROR },
    ]);
  });

  it('errores de from (rango) y days se acumulan', () => {
    expect(validateOccupancyQuery({ from: '9999-12-31', days: '99' }, NOW).errors.map((e) => e.field)).toEqual([
      'from',
      'days',
    ]);
  });

  it('usa clock.now() por default', () => {
    const spy = jest.spyOn(clock, 'now').mockReturnValue(NOW);
    try {
      expect(validateOccupancyQuery({ from: MAX_FROM }).errors).toEqual([]);
      spy.mockReturnValue(new Date('2025-01-01T15:00:00.000Z'));
      expect(validateOccupancyQuery({ from: MAX_FROM }).errors).toEqual([
        { field: 'from', message: OCCUPANCY_FROM_RANGE_ERROR },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('GET /api/venues/:venueId/occupancy — rango de from (SCRUM-93)', () => {
  let app: ReturnType<typeof createTestApp>;
  let user: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    jest.spyOn(clock, 'now').mockReturnValue(NOW);
    app = createTestApp();
    user = await seedUser('jugador@fenix.app', 'Jugador');
    __seedVenue({ id: 'venue-v', name: 'Cancha V', ownerId: user.id });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function get(qs: string): request.Test {
    return request(app).get(`/api/venues/venue-v/occupancy${qs}`).set('Authorization', bearer(user));
  }

  it.each([`?from=${MIN_FROM}`, `?from=${MAX_FROM}&days=14`, ''])('AC-3: %s → 200', async (qs) => {
    const res = await get(qs);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
  });

  it.each(['0001-01-01', '9999-12-31', '2025-11-03', '2027-11-05'])(
    'AC-1/AC-2/AC-6 (regresión): from=%s → 400 errors[from], sin 500',
    async (from) => {
      const res = await get(`?from=${from}&days=14`);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'error',
        message: QUERY_INVALID_MESSAGE,
        errors: [{ field: 'from', message: OCCUPANCY_FROM_RANGE_ERROR }],
      });
    },
  );

  it('sin sesión → 401 (permisos sin cambios)', async () => {
    const res = await request(app).get('/api/venues/venue-v/occupancy?from=9999-12-31');
    expect(res.status).toBe(401);
  });
});
