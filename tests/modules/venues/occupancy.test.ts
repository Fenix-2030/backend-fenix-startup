import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedMatch, __seedVenue } from '../../helpers/prismaMock';
import {
  OCCUPANCY_DAYS_ERROR,
  OCCUPANCY_FROM_ERROR,
  QUERY_INVALID_MESSAGE,
  validateOccupancyQuery,
} from '../../../src/modules/venues/validation';
import { REPEATED_QUERY_PARAM_ERROR, UNKNOWN_QUERY_PARAM_ERROR } from '../../../src/utils/queryParams';
import { toVenueOccupancy } from '../../../src/modules/venues/serialization';
import { clock } from '../../../src/utils/clock';

/**
 * SCRUM-24: GET /api/venues/:venueId/occupancy?from=YYYY-MM-DD&days=N.
 * Fechas de Chile en diciembre = UTC−3.
 */
const CL = (date: string, hhmm: string): Date => new Date(`${date}T${hhmm}:00-03:00`);

/** Hoy en Chile, calculado aparte de la implementación. */
function todayInChile(): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const get = (type: string): string => parts.find((p) => p.type === type)!.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

const D = (iso: string): { year: number; month: number; day: number } => {
  const [year, month, day] = iso.split('-').map(Number);
  return { year, month, day };
};

describe('validateOccupancyQuery (SCRUM-24, AC-07)', () => {
  const NOW = new Date('2026-12-05T02:30:00.000Z'); // 2026-12-04 23:30 en Chile

  it('mensajes del contrato', () => {
    expect(OCCUPANCY_FROM_ERROR).toBe('from debe ser una fecha válida con formato AAAA-MM-DD');
    expect(OCCUPANCY_DAYS_ERROR).toBe('days debe ser un entero entre 1 y 14');
    expect(QUERY_INVALID_MESSAGE).toBe('Parámetros de búsqueda inválidos');
  });

  it('sin params → from = hoy en Chile (no en UTC) y days = 7', () => {
    expect(validateOccupancyQuery({}, NOW)).toEqual({ errors: [], value: { from: D('2026-12-04'), days: 7 } });
  });

  it('usa el reloj real por default', () => {
    expect(validateOccupancyQuery({}).value?.from).toEqual(D(todayInChile()));
  });

  it.each([
    [{ from: '2026-12-05', days: '1' }, { from: D('2026-12-05'), days: 1 }],
    [{ from: '2026-12-05', days: '14' }, { from: D('2026-12-05'), days: 14 }],
    [{ days: '3' }, { from: D('2026-12-04'), days: 3 }],
  ])('acepta %j', (query, expected) => {
    expect(validateOccupancyQuery(query, NOW)).toEqual({ errors: [], value: expected });
  });

  it('acepta el 29-feb de un año bisiesto (dentro de la ventana de SCRUM-93)', () => {
    const leapNow = new Date('2024-06-01T16:00:00.000Z');
    expect(validateOccupancyQuery({ from: '2024-02-29' }, leapNow)).toEqual({
      errors: [],
      value: { from: D('2024-02-29'), days: 7 },
    });
  });

  it.each([
    [{ days: '0' }, 'days'],
    [{ days: '15' }, 'days'],
    [{ days: '1.5' }, 'days'],
    [{ days: '-1' }, 'days'],
    [{ days: '+1' }, 'days'],
    [{ days: '1e1' }, 'days'],
    [{ days: '' }, 'days'],
    [{ from: '2026-02-30' }, 'from'],
    [{ from: '05-12-2026' }, 'from'],
    [{ from: '' }, 'from'],
  ])('rechaza %j en %s', (query, field) => {
    const { errors, value } = validateOccupancyQuery(query, NOW);
    expect(value).toBeNull();
    expect(errors).toEqual([
      { field, message: field === 'from' ? OCCUPANCY_FROM_ERROR : OCCUPANCY_DAYS_ERROR },
    ]);
  });

  // SCRUM-92: forma de la query antes que los valores (rejectUnknownQuery).
  it.each([
    [{ foo: '1' }, 'foo', UNKNOWN_QUERY_PARAM_ERROR],
    [{ from: '2026-12-05', foo: '1' }, 'foo', UNKNOWN_QUERY_PARAM_ERROR],
    [{ Days: '3' }, 'Days', UNKNOWN_QUERY_PARAM_ERROR],
    [{ days: ['1', '2'] }, 'days', REPEATED_QUERY_PARAM_ERROR],
    [{ from: ['2026-12-05', '2026-12-06'] }, 'from', REPEATED_QUERY_PARAM_ERROR],
    [{ from: { x: '2026-12-05' } }, 'from', REPEATED_QUERY_PARAM_ERROR],
  ])('SCRUM-92: rechaza la forma %j en %s', (query, field, message) => {
    expect(validateOccupancyQuery(query, NOW)).toEqual({ errors: [{ field, message }], value: null });
  });

  it('SCRUM-92: con un desconocido no valida valores (solo reporta la forma)', () => {
    expect(validateOccupancyQuery({ foo: '1', days: '99' }, NOW).errors).toEqual([
      { field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR },
    ]);
  });

  it('acumula errores de from y days', () => {
    const { errors } = validateOccupancyQuery({ from: 'x', days: '99' }, NOW);
    expect(errors.map((e) => e.field)).toEqual(['from', 'days']);
  });

  it('query no objeto → defaults', () => {
    expect(validateOccupancyQuery(undefined, NOW).value).toEqual({ from: D('2026-12-04'), days: 7 });
  });
});

describe('toVenueOccupancy (SCRUM-24, sin PII)', () => {
  it('serializa solo startAt/endAt en ISO UTC', () => {
    const rows = [
      { startAt: new Date('2026-12-05T13:00:00.000Z'), endAt: new Date('2026-12-05T14:00:00.000Z'), id: 'x', ownerId: 'y' },
    ];
    expect(toVenueOccupancy('v1', '2026-12-05', 1, rows)).toEqual({
      venueId: 'v1',
      from: '2026-12-05',
      days: 1,
      blocks: [{ startAt: '2026-12-05T13:00:00.000Z', endAt: '2026-12-05T14:00:00.000Z' }],
    });
  });
});

describe('GET /api/venues/:venueId/occupancy (SCRUM-24, AC-06..AC-08)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let stranger: TestUser;

  // SCRUM-93: `from` debe caer en [hoy − 365, hoy + 365]; las fechas fijas de
  // esta suite (2026-12, 2027-09) requieren un reloj fijo (hoy = 2026-12-04 en Chile).
  const HTTP_NOW = new Date('2026-12-05T02:30:00.000Z');

  beforeEach(async () => {
    __resetMockPrisma();
    jest.spyOn(clock, 'now').mockReturnValue(HTTP_NOW);
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
    stranger = await seedUser('otro@fenix.app', 'Otro Usuario');
    __seedVenue({ id: 'venue-v', name: 'Cancha V', ownerId: owner.id });
    __seedVenue({ id: 'venue-w', name: 'Cancha W', ownerId: owner.id });
    __seedVenue({ id: 'venue-arch', name: 'Archivada', ownerId: owner.id, archived: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function seed(venueId: string, status: string, start: Date, end: Date): void {
    __seedMatch({ venueId, ownerId: stranger.id, status, startAt: start, endAt: end });
  }

  it('AC-06: exactamente los 3 confirmados que se cruzan con el día, ordenados, solo startAt/endAt', async () => {
    seed('venue-v', 'confirmado', CL('2026-12-05', '23:00'), CL('2026-12-06', '00:00'));
    seed('venue-v', 'confirmado', CL('2026-12-05', '10:00'), CL('2026-12-05', '11:00'));
    seed('venue-v', 'confirmado', CL('2026-12-04', '23:30'), CL('2026-12-05', '00:30'));
    seed('venue-v', 'confirmado', CL('2026-12-06', '10:00'), CL('2026-12-06', '11:00'));
    seed('venue-v', 'propuesto', CL('2026-12-05', '15:00'), CL('2026-12-05', '16:00'));
    seed('venue-v', 'cancelado', CL('2026-12-05', '16:00'), CL('2026-12-05', '17:00'));
    seed('venue-v', 'rechazado', CL('2026-12-05', '17:00'), CL('2026-12-05', '18:00'));
    seed('venue-w', 'confirmado', CL('2026-12-05', '12:00'), CL('2026-12-05', '13:00'));
    // Borde: termina justo al inicio de la ventana → no se cruza.
    seed('venue-v', 'confirmado', CL('2026-12-04', '23:00'), CL('2026-12-05', '00:00'));

    const res = await request(app)
      .get('/api/venues/venue-v/occupancy?from=2026-12-05&days=1')
      .set('Authorization', bearer(stranger));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: 'success',
      data: {
        venueId: 'venue-v',
        from: '2026-12-05',
        days: 1,
        blocks: [
          { startAt: '2026-12-05T02:30:00.000Z', endAt: '2026-12-05T03:30:00.000Z' },
          { startAt: '2026-12-05T13:00:00.000Z', endAt: '2026-12-05T14:00:00.000Z' },
          { startAt: '2026-12-06T02:00:00.000Z', endAt: '2026-12-06T03:00:00.000Z' },
        ],
      },
    });
    for (const block of res.body.data.blocks) {
      expect(Object.keys(block).sort()).toEqual(['endAt', 'startAt']);
    }
  });

  it('days amplía la ventana (from=2026-12-05&days=2 incluye el del 06)', async () => {
    seed('venue-v', 'confirmado', CL('2026-12-06', '10:00'), CL('2026-12-06', '11:00'));
    seed('venue-v', 'confirmado', CL('2026-12-07', '00:00'), CL('2026-12-07', '01:00'));

    const res = await request(app)
      .get('/api/venues/venue-v/occupancy?from=2026-12-05&days=2')
      .set('Authorization', bearer(stranger));

    expect(res.status).toBe(200);
    expect(res.body.data.blocks).toEqual([
      { startAt: '2026-12-06T13:00:00.000Z', endAt: '2026-12-06T14:00:00.000Z' },
    ]);
  });

  it('AC-09: día del salto a horario de verano (2027-09-05): entra 01:00–02:00 y no 22:00–23:00 del día anterior', async () => {
    // 01:00 del 05-09 ya es −03; 22:00 del 04-09 todavía es −04.
    seed('venue-v', 'confirmado', new Date('2027-09-05T01:00:00-03:00'), new Date('2027-09-05T02:00:00-03:00'));
    seed('venue-v', 'confirmado', new Date('2027-09-04T22:00:00-04:00'), new Date('2027-09-04T23:00:00-04:00'));

    const res = await request(app)
      .get('/api/venues/venue-v/occupancy?from=2027-09-05&days=1')
      .set('Authorization', bearer(stranger));

    expect(res.status).toBe(200);
    expect(res.body.data.blocks).toEqual([
      { startAt: '2027-09-05T04:00:00.000Z', endAt: '2027-09-05T05:00:00.000Z' },
    ]);
  });

  it('sin bloques → blocks: []', async () => {
    const res = await request(app)
      .get('/api/venues/venue-v/occupancy?from=2026-12-05&days=1')
      .set('Authorization', bearer(stranger));
    expect(res.status).toBe(200);
    expect(res.body.data.blocks).toEqual([]);
  });

  it('AC-07: sin params → 200 con from = hoy en Chile y days = 7 (número)', async () => {
    const res = await request(app).get('/api/venues/venue-v/occupancy').set('Authorization', bearer(stranger));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ venueId: 'venue-v', from: '2026-12-04', days: 7, blocks: [] });
  });

  it('AC-07: from = hoy en Chile → 200', async () => {
    const res = await request(app)
      .get('/api/venues/venue-v/occupancy?from=2026-12-04')
      .set('Authorization', bearer(stranger));
    expect(res.status).toBe(200);
  });

  it.each([
    ['days=0', 'days'],
    ['days=15', 'days'],
    ['days=1.5', 'days'],
    ['from=2026-02-30', 'from'],
    ['from=05-12-2026', 'from'],
  ])('AC-07: %s → 400 con errors[].field = %s', async (qs, field) => {
    const res = await request(app).get(`/api/venues/venue-v/occupancy?${qs}`).set('Authorization', bearer(stranger));
    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Parámetros de búsqueda inválidos');
    expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual([field]);
  });

  // SCRUM-92 AC-1: params desconocidos y repetidos en ocupación → 400 con su field.
  it.each([
    ['foo=1', [{ field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR }]],
    ['from=2026-12-05&days=1&foo=1', [{ field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR }]],
    ['foo=1&bar=2', [{ field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR }, { field: 'bar', message: UNKNOWN_QUERY_PARAM_ERROR }]],
    ['days=1&days=2', [{ field: 'days', message: REPEATED_QUERY_PARAM_ERROR }]],
    ['from=2026-12-05&from=2026-12-06', [{ field: 'from', message: REPEATED_QUERY_PARAM_ERROR }]],
    ['from[x]=2026-12-05', [{ field: 'from', message: REPEATED_QUERY_PARAM_ERROR }]],
  ])('SCRUM-92 AC-1: ?%s → 400 con errors %j', async (qs, errors) => {
    const res = await request(app).get(`/api/venues/venue-v/occupancy?${qs}`).set('Authorization', bearer(stranger));
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'error', message: 'Parámetros de búsqueda inválidos', errors });
  });

  it('SCRUM-92 AC-2: from y days válidos juntos siguen dando 200', async () => {
    seed('venue-v', 'confirmado', CL('2026-12-05', '10:00'), CL('2026-12-05', '11:00'));
    const res = await request(app)
      .get('/api/venues/venue-v/occupancy?days=1&from=2026-12-05')
      .set('Authorization', bearer(stranger));
    expect(res.status).toBe(200);
    expect(res.body.data.blocks).toHaveLength(1);
  });

  it('SCRUM-92: param desconocido → 400 antes que el 404 de cancha', async () => {
    const res = await request(app).get('/api/venues/no-existe/occupancy?foo=1').set('Authorization', bearer(stranger));
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual([{ field: 'foo', message: UNKNOWN_QUERY_PARAM_ERROR }]);
  });

  it('AC-08: sin token → 401', async () => {
    const res = await request(app).get('/api/venues/venue-v/occupancy');
    expect(res.status).toBe(401);
    expect(res.body.status).toBe('error');
  });

  it('AC-08: id inexistente → 404 "Cancha no encontrada"', async () => {
    const res = await request(app).get('/api/venues/no-existe/occupancy').set('Authorization', bearer(stranger));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Cancha no encontrada' });
  });

  it('AC-08: archivada ajena → 404 plano', async () => {
    const res = await request(app).get('/api/venues/venue-arch/occupancy').set('Authorization', bearer(stranger));
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'error', message: 'Cancha no encontrada' });
  });

  it('AC-08: archivada propia → 200', async () => {
    seed('venue-arch', 'confirmado', CL('2026-12-05', '10:00'), CL('2026-12-05', '11:00'));
    const res = await request(app)
      .get('/api/venues/venue-arch/occupancy?from=2026-12-05&days=1')
      .set('Authorization', bearer(owner));
    expect(res.status).toBe(200);
    expect(res.body.data.blocks).toHaveLength(1);
  });

  it('id de cancha malformado → 400 "El id de la cancha es inválido"', async () => {
    const res = await request(app).get('/api/venues/bad%20id!/occupancy').set('Authorization', bearer(stranger));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('El id de la cancha es inválido');
  });

  it('400 de query antes que 404 de cancha', async () => {
    const res = await request(app).get('/api/venues/no-existe/occupancy?days=0').set('Authorization', bearer(stranger));
    expect(res.status).toBe(400);
  });
});
