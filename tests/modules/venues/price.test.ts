import request from 'supertest';
import { findTeamVenuePage } from '../../../src/modules/venues/teamOrderQuery';
import { OFFENSIVE_CONTENT_CODE as POSTS_OFFENSIVE_CONTENT_CODE } from '../../../src/modules/posts/service';
import { UNKNOWN_FIELD_ERROR } from '../../../src/modules/posts/validation';
import { toVenuePriceView } from '../../../src/modules/venues/serialization';
import {
  OFFENSIVE_CONTENT_CODE,
  PRICE_NOTE_FIELD,
  PRICE_NOTE_OFFENSIVE_MESSAGE,
} from '../../../src/modules/venues/service';
import {
  EMPTY_UPDATE_ERROR,
  PRICE_ERROR,
  PRICE_FORMAT_ERROR,
  PRICE_FORMATS,
  PRICE_NOTE_ERROR,
  PRICE_PER_HOUR_ERROR,
  validateCreateVenue,
  validateUpdateVenue,
} from '../../../src/modules/venues/validation';
import { freezeMatchesClock, seedProposalWorld, seedSidedMatch } from '../../helpers/matchesTestUtils';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import {
  __resetMockPrisma,
  __seedTeam,
  __seedTeamMember,
  __seedVenue,
  __storedVenueById,
  __storedVenues,
} from '../../helpers/prismaMock';

/**
 * SCRUM-222 (contrato de gestión deportiva §2) · precio de la cancha: validación
 * pura, serialización y capa HTTP con Prisma simulado. El CHECK de la base, las
 * columnas reales y la concurrencia se prueban contra PostgreSQL en
 * tests/integration/venues.price.int.test.ts.
 */
jest.mock('../../../src/modules/venues/teamOrderQuery', () => {
  const actual = jest.requireActual('../../../src/modules/venues/teamOrderQuery');
  return { ...actual, findTeamVenuePage: jest.fn() };
});

const findTeamVenuePageMock = findTeamVenuePage as jest.MockedFunction<typeof findTeamVenuePage>;

const VALID_CREATE = {
  name: 'Cancha Los Robles',
  sports: ['futbol'],
  address: 'Av. Siempre Viva 742',
  city: 'Santiago',
  comunaId: 'nunoa',
};

/** Texto que el filtro del muro bloquea (frase de la lista de posts/profanity). */
const OFFENSIVE_NOTE = 'Cancha para un saco de wea';

describe('Precio de la cancha · validación (SCRUM-222)', () => {
  const create = (price: unknown) => validateCreateVenue({ ...VALID_CREATE, price });
  const update = (price: unknown) => validateUpdateVenue({ price });

  it('tokens de formato: EXACTAMENTE f5|f7|f11', () => {
    expect(PRICE_FORMATS).toEqual(['f5', 'f7', 'f11']);
  });

  it('POST: `price` ausente o null → null (sin precio)', () => {
    expect(validateCreateVenue(VALID_CREATE).value?.price).toBeNull();
    expect(create(null).value?.price).toBeNull();
  });

  it('PATCH: solo `price` ya es un patch válido; null = quitar; ausente = no viaja', () => {
    expect(update({ perHour: 25000 }).value).toEqual({ price: { perHour: 25000, format: null, note: null } });
    expect(update(null).value).toEqual({ price: null });
    expect(validateUpdateVenue({ name: 'Otro' }).value).toEqual({ name: 'Otro' });
    expect(validateUpdateVenue({}).errors).toEqual([{ field: 'body', message: EMPTY_UPDATE_ERROR }]);
  });

  it('objeto completo: normaliza `format` y `note` ausentes o null a null, y recorta la nota', () => {
    expect(create({ perHour: 25000, format: 'f7', note: '  Con camarines  ' }).value?.price).toEqual({
      perHour: 25000,
      format: 'f7',
      note: 'Con camarines',
    });
    expect(create({ perHour: 1 }).value?.price).toEqual({ perHour: 1, format: null, note: null });
    expect(create({ perHour: 1_000_000, format: null, note: null }).value?.price).toEqual({
      perHour: 1_000_000,
      format: null,
      note: null,
    });
    for (const format of PRICE_FORMATS) {
      expect(update({ perHour: 30000, format }).value?.price?.format).toBe(format);
    }
  });

  it.each([
    ['string', 'no'],
    ['número', 25000],
    ['array', [{ perHour: 25000 }]],
    ['booleano', true],
  ])('`price` que no es objeto ni null (%s) → error en `price`', (_name, price) => {
    for (const result of [create(price), update(price)]) {
      expect(result.value).toBeNull();
      expect(result.errors).toEqual([{ field: 'price', message: PRICE_ERROR }]);
    }
  });

  it.each([
    ['ausente', undefined],
    ['null', null],
    ['0', 0],
    ['negativo', -1],
    ['1.000.001', 1_000_001],
    ['decimal', 25000.5],
    ['string numérico', '25000'],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['booleano', true],
  ])('perHour %s → error en `price.perHour`', (_name, perHour) => {
    for (const result of [create({ perHour }), update({ perHour })]) {
      expect(result.value).toBeNull();
      expect(result.errors).toEqual([{ field: 'price.perHour', message: PRICE_PER_HOUR_ERROR }]);
    }
  });

  it.each(['F7', 'f6', '', 'futbol', 7, true, ['f7']])('format %p → error en `price.format`', (format) => {
    const result = update({ perHour: 25000, format });
    expect(result.value).toBeNull();
    expect(result.errors).toEqual([{ field: 'price.format', message: PRICE_FORMAT_ERROR }]);
  });

  describe('note: la misma validación de texto del muro (posts/validation.validateText)', () => {
    const note = (value: unknown) => update({ perHour: 25000, note: value });

    it('1 a 80 caracteres tras trim; el largo se cuenta en code points', () => {
      expect(note('a').value?.price?.note).toBe('a');
      expect(note('a'.repeat(80)).value?.price?.note).toHaveLength(80);
      expect(note(`  ${'a'.repeat(80)}  `).value?.price?.note).toHaveLength(80);
      // 80 emojis = 80 code points (160 unidades UTF-16): entra.
      expect(note('⚽'.repeat(80)).value).not.toBeNull();
      expect(note('😀'.repeat(80)).value).not.toBeNull();
      expect(note('😀'.repeat(81)).value).toBeNull();
    });

    it.each([
      ['vacía', ''],
      ['solo espacios', '    '],
      ['81 caracteres', 'a'.repeat(81)],
      ['no string', 42],
      ['objeto', { text: 'x' }],
      ['NUL', 'con\u0000nulo'],
      ['control C0', 'campana\u0007'],
      ['override bidi', 'precio ‮oculto'],
      ['solo invisibles', '​‍﻿'],
    ])('nota %s → error en `price.note`', (_name, value) => {
      const result = note(value);
      expect(result.value).toBeNull();
      expect(result.errors).toEqual([{ field: 'price.note', message: PRICE_NOTE_ERROR }]);
    });

    it('salto de línea y tildes se aceptan como en el muro', () => {
      expect(note('Incluye petos.\nEstacionamiento atrás').value?.price?.note).toBe(
        'Incluye petos.\nEstacionamiento atrás',
      );
    });
  });

  it('objeto estricto: una clave desconocida dentro de `price` → error `price.<clave>`', () => {
    const result = update({ perHour: 25000, currency: 'USD', perMatch: 1 });
    expect(result.value).toBeNull();
    expect(result.errors).toEqual([
      { field: 'price.currency', message: UNKNOWN_FIELD_ERROR },
      { field: 'price.perMatch', message: UNKNOWN_FIELD_ERROR },
    ]);
  });

  it('acumula todos los errores del objeto y los de otros campos', () => {
    const result = validateUpdateVenue({ name: '', price: { perHour: 0, format: 'f9', note: '', extra: 1 } });
    expect(result.value).toBeNull();
    expect(result.errors.map((e) => e.field)).toEqual([
      'name',
      'price.extra',
      'price.perHour',
      'price.format',
      'price.note',
    ]);
  });

  it('el código del 422 es el MISMO del muro', () => {
    expect(OFFENSIVE_CONTENT_CODE).toBe(POSTS_OFFENSIVE_CONTENT_CODE);
    expect(OFFENSIVE_CONTENT_CODE).toBe('OFFENSIVE_CONTENT');
  });
});

describe('Precio de la cancha · serialización (SCRUM-222)', () => {
  it('sin precio → null; con precio → { perHour, format, note }', () => {
    expect(toVenuePriceView({ pricePerHour: null, priceFormat: null, priceNote: null })).toBeNull();
    expect(toVenuePriceView({ pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' })).toEqual({
      perHour: 25000,
      format: 'f7',
      note: 'Con camarines',
    });
    expect(toVenuePriceView({ pricePerHour: 18000, priceFormat: null, priceNote: null })).toEqual({
      perHour: 18000,
      format: null,
      note: null,
    });
  });

  it('una fila incoherente (formato o nota sin precio) no expone nada: manda pricePerHour', () => {
    expect(toVenuePriceView({ pricePerHour: null, priceFormat: 'f7', priceNote: 'huérfana' })).toBeNull();
  });
});

describe('Precio de la cancha · HTTP (SCRUM-222)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;
  let stranger: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    findTeamVenuePageMock.mockReset();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
    stranger = await seedUser('otro@fenix.app', 'Otro Usuario');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function post(body: Record<string, unknown>, user: TestUser = owner): request.Test {
    return request(app).post('/api/venues').set('Authorization', bearer(user)).send(body);
  }

  function patch(venueId: string, body: Record<string, unknown>, user: TestUser = owner): request.Test {
    return request(app).patch(`/api/venues/${venueId}`).set('Authorization', bearer(user)).send(body);
  }

  function detail(venueId: string, user: TestUser = stranger): request.Test {
    return request(app).get(`/api/venues/${venueId}`).set('Authorization', bearer(user));
  }

  /** Cancha existente SIN precio (como las previas a la migración). */
  function seedLegacyVenue(id = 'venue-a'): void {
    __seedVenue({ id, name: 'Cancha Los Robles', sports: ['futbol'], ownerId: owner.id, comunaId: 'nunoa' });
  }

  function storedPrice(id: string): { pricePerHour: number | null; priceFormat: string | null; priceNote: string | null } {
    const venue = __storedVenueById(id);
    return {
      pricePerHour: venue?.pricePerHour ?? null,
      priceFormat: venue?.priceFormat ?? null,
      priceNote: venue?.priceNote ?? null,
    };
  }

  describe('POST /api/venues', () => {
    it('con precio completo → 201; el detalle lo devuelve y se guardan las 3 columnas', async () => {
      const res = await post({ ...VALID_CREATE, price: { perHour: 25000, format: 'f7', note: ' Con camarines ' } });
      expect(res.status).toBe(201);
      expect(res.body.data.price).toEqual({ perHour: 25000, format: 'f7', note: 'Con camarines' });
      expect(storedPrice(res.body.data.id)).toEqual({
        pricePerHour: 25000,
        priceFormat: 'f7',
        priceNote: 'Con camarines',
      });
    });

    it('solo `perHour` → format y note en null', async () => {
      const res = await post({ ...VALID_CREATE, price: { perHour: 18000 } });
      expect(res.status).toBe(201);
      expect(res.body.data.price).toEqual({ perHour: 18000, format: null, note: null });
    });

    it('sin `price` (cliente actual) o con `price: null` → 201 con price null', async () => {
      const absent = await post(VALID_CREATE);
      const explicit = await post({ ...VALID_CREATE, name: 'Otra', price: null });
      for (const res of [absent, explicit]) {
        expect(res.status).toBe(201);
        expect(res.body.data.price).toBeNull();
        expect(storedPrice(res.body.data.id)).toEqual({ pricePerHour: null, priceFormat: null, priceNote: null });
      }
    });

    it('el formato no depende de los deportes de la cancha (el contrato no lo cruza)', async () => {
      const res = await post({ ...VALID_CREATE, sports: ['basquetbol'], price: { perHour: 20000, format: 'f5' } });
      expect(res.status).toBe(201);
      expect(res.body.data.price.format).toBe('f5');
    });

    it.each([
      ['perHour 0', { perHour: 0 }, 'price.perHour'],
      ['perHour sobre el tope', { perHour: 1_000_001 }, 'price.perHour'],
      ['perHour string', { perHour: '25000' }, 'price.perHour'],
      ['formato inválido', { perHour: 25000, format: 'f9' }, 'price.format'],
      ['nota de 81 caracteres', { perHour: 25000, note: 'a'.repeat(81) }, 'price.note'],
      ['nota vacía', { perHour: 25000, note: '   ' }, 'price.note'],
      ['clave desconocida', { perHour: 25000, moneda: 'USD' }, 'price.moneda'],
      ['formato sin precio', { format: 'f7' }, 'price.perHour'],
    ])('400 y no se crea nada — %s', async (_name, price, field) => {
      const res = await post({ ...VALID_CREATE, price });
      expect(res.status).toBe(400);
      expect(res.body.status).toBe('error');
      expect(res.body.message).toBe('Datos de cancha inválidos');
      expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual([field]);
      expect(__storedVenues()).toHaveLength(0);
    });

    it('nota ofensiva → 422 OFFENSIVE_CONTENT en `price.note`, sin revelar la palabra y sin crear nada', async () => {
      const res = await post({ ...VALID_CREATE, price: { perHour: 25000, note: OFFENSIVE_NOTE } });
      expect(res.status).toBe(422);
      expect(res.body).toEqual({
        status: 'error',
        message: PRICE_NOTE_OFFENSIVE_MESSAGE,
        errors: [{ field: PRICE_NOTE_FIELD, code: 'OFFENSIVE_CONTENT', message: PRICE_NOTE_OFFENSIVE_MESSAGE }],
      });
      expect(JSON.stringify(res.body)).not.toMatch(/saco|wea/i);
      expect(__storedVenues()).toHaveLength(0);
    });

    it('el filtro es el del muro: disfraces (leet, deletreo) también se bloquean; lo coloquial pasa', async () => {
      for (const note of ['p.u.t.a cancha', 'cancha de un 4we0n4o']) {
        const res = await post({ ...VALID_CREATE, price: { perHour: 25000, note } });
        expect(res.status).toBe(422);
        expect(res.body.errors[0].code).toBe('OFFENSIVE_CONTENT');
      }
      const ok = await post({ ...VALID_CREATE, price: { perHour: 25000, note: 'Weón, la mejor cancha de Putaendo' } });
      expect(ok.status).toBe(201);
    });
  });

  describe('PATCH /api/venues/:venueId', () => {
    it('el dueño pone el precio a una cancha existente (sin precio) y el resto queda igual', async () => {
      seedLegacyVenue();
      const res = await patch('venue-a', { price: { perHour: 25000, format: 'f7', note: 'Con camarines' } });
      expect(res.status).toBe(200);
      expect(res.body.data.price).toEqual({ perHour: 25000, format: 'f7', note: 'Con camarines' });
      expect(res.body.data.name).toBe('Cancha Los Robles');
      expect(res.body.data.comuna).toEqual({ id: 'nunoa', nombre: 'Ñuñoa' });
      expect(storedPrice('venue-a')).toEqual({ pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' });
    });

    it('el objeto REEMPLAZA el precio completo: lo que no viene queda en null', async () => {
      __seedVenue({ id: 'venue-a', name: 'A', ownerId: owner.id, pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' });
      const res = await patch('venue-a', { price: { perHour: 30000 } });
      expect(res.status).toBe(200);
      expect(res.body.data.price).toEqual({ perHour: 30000, format: null, note: null });
      expect(storedPrice('venue-a')).toEqual({ pricePerHour: 30000, priceFormat: null, priceNote: null });
    });

    it('`price: null` quita el precio (las 3 columnas en null)', async () => {
      __seedVenue({ id: 'venue-a', name: 'A', ownerId: owner.id, pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' });
      const res = await patch('venue-a', { price: null });
      expect(res.status).toBe(200);
      expect(res.body.data.price).toBeNull();
      expect(storedPrice('venue-a')).toEqual({ pricePerHour: null, priceFormat: null, priceNote: null });
    });

    it('un PATCH que no menciona `price` no lo toca', async () => {
      __seedVenue({ id: 'venue-a', name: 'A', ownerId: owner.id, pricePerHour: 25000, priceFormat: 'f5', priceNote: null });
      const res = await patch('venue-a', { name: 'Nuevo nombre' });
      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Nuevo nombre');
      expect(res.body.data.price).toEqual({ perHour: 25000, format: 'f5', note: null });
    });

    it('`price` junto con otros campos (incluido el par lat/lng) se aplica en el mismo PATCH', async () => {
      seedLegacyVenue();
      const res = await patch('venue-a', { name: 'Con todo', lat: -33.45, lng: -70.66, price: { perHour: 22000 } });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        name: 'Con todo',
        lat: -33.45,
        lng: -70.66,
        price: { perHour: 22000, format: null, note: null },
      });
    });

    it('solo el dueño: otro usuario 403, sin sesión 401; el precio no cambia', async () => {
      __seedVenue({ id: 'venue-a', name: 'A', ownerId: owner.id, pricePerHour: 25000 });

      const asStranger = await patch('venue-a', { price: { perHour: 1 } }, stranger);
      expect(asStranger.status).toBe(403);
      expect(asStranger.body).toEqual({
        status: 'error',
        message: 'Solo el dueño de la cancha puede realizar esta acción',
      });

      const removal = await patch('venue-a', { price: null }, stranger);
      expect(removal.status).toBe(403);

      const anonymous = await request(app).patch('/api/venues/venue-a').send({ price: null });
      expect(anonymous.status).toBe(401);

      expect(storedPrice('venue-a').pricePerHour).toBe(25000);
    });

    it('cancha inexistente o archivada ajena → 404; archivada propia → 409 (como hoy)', async () => {
      __seedVenue({ id: 'venue-arch', name: 'Archivada', ownerId: owner.id, archived: true });

      expect((await patch('no-existe', { price: { perHour: 1000 } })).status).toBe(404);
      expect((await patch('venue-arch', { price: { perHour: 1000 } }, stranger)).status).toBe(404);
      const own = await patch('venue-arch', { price: { perHour: 1000 } });
      expect(own.status).toBe(409);
      expect(storedPrice('venue-arch').pricePerHour).toBeNull();
    });

    it.each([
      ['perHour decimal', { perHour: 100.5 }, 'price.perHour'],
      ['formato en mayúscula', { perHour: 25000, format: 'F7' }, 'price.format'],
      ['nota con carácter de control', { perHour: 25000, note: 'x\u0000y' }, 'price.note'],
      ['clave desconocida', { perHour: 25000, perHalf: 12500 }, 'price.perHalf'],
    ])('400 y el precio guardado no cambia — %s', async (_name, price, field) => {
      __seedVenue({ id: 'venue-a', name: 'A', ownerId: owner.id, pricePerHour: 25000, priceFormat: 'f7' });
      const res = await patch('venue-a', { price });
      expect(res.status).toBe(400);
      expect(res.body.errors.map((e: { field: string }) => e.field)).toEqual([field]);
      expect(storedPrice('venue-a')).toEqual({ pricePerHour: 25000, priceFormat: 'f7', priceNote: null });
    });

    it('nota ofensiva → 422 OFFENSIVE_CONTENT y no se guarda nada (ni los otros campos del body)', async () => {
      __seedVenue({ id: 'venue-a', name: 'A', ownerId: owner.id, pricePerHour: 25000 });
      const res = await patch('venue-a', { name: 'No debe quedar', price: { perHour: 30000, note: OFFENSIVE_NOTE } });
      expect(res.status).toBe(422);
      expect(res.body.errors).toEqual([
        { field: 'price.note', code: 'OFFENSIVE_CONTENT', message: PRICE_NOTE_OFFENSIVE_MESSAGE },
      ]);
      expect(__storedVenueById('venue-a')?.name).toBe('A');
      expect(storedPrice('venue-a')).toEqual({ pricePerHour: 25000, priceFormat: null, priceNote: null });
    });

    it('422 antes que la autorización (como el muro): no depende de la cancha ni revela si existe', async () => {
      __seedVenue({ id: 'venue-a', name: 'A', ownerId: owner.id });
      const body = { price: { perHour: 30000, note: OFFENSIVE_NOTE } };
      const asStranger = await patch('venue-a', body, stranger);
      const missing = await patch('no-existe', body, stranger);
      expect(asStranger.status).toBe(422);
      expect(missing.status).toBe(422);
      expect(asStranger.body).toEqual(missing.body);
    });
  });

  describe('vistas de cancha', () => {
    beforeEach(() => {
      __seedVenue({
        id: 'v-precio',
        name: 'Con precio',
        ownerId: owner.id,
        comunaId: 'nunoa',
        pricePerHour: 25000,
        priceFormat: 'f7',
        priceNote: 'Con camarines',
        createdAt: new Date('2026-10-20T12:00:00.000Z'),
      });
      __seedVenue({
        id: 'v-legacy',
        name: 'Sin precio',
        ownerId: owner.id,
        createdAt: new Date('2026-10-20T11:00:00.000Z'),
      });
    });

    it('detalle: `price` para cualquier usuario que ve la cancha; null si no tiene', async () => {
      const priced = await detail('v-precio');
      expect(priced.status).toBe(200);
      expect(priced.body.data.price).toEqual({ perHour: 25000, format: 'f7', note: 'Con camarines' });

      const legacy = await detail('v-legacy');
      expect(legacy.status).toBe(200);
      expect(legacy.body.data.price).toBeNull();
      expect(Object.keys(legacy.body.data)).toContain('price');
    });

    it('resumen (GET /api/venues): cada cancha trae `price` u null', async () => {
      const res = await request(app).get('/api/venues').set('Authorization', bearer(stranger));
      expect(res.status).toBe(200);
      expect(res.body.data.venues.map((v: { id: string; price: unknown }) => [v.id, v.price])).toEqual([
        ['v-precio', { perHour: 25000, format: 'f7', note: 'Con camarines' }],
        ['v-legacy', null],
      ]);
    });

    it('resumen por equipo (GET /api/venues?forTeamId): también trae `price`', async () => {
      __seedTeam({ id: 'team-a', name: 'A', sport: 'futbol' });
      __seedTeamMember({ teamId: 'team-a', userId: stranger.id, role: 'jugador' });
      findTeamVenuePageMock.mockResolvedValue({
        rows: [
          { id: 'v-precio', inTeamComunas: true },
          { id: 'v-legacy', inTeamComunas: false },
        ],
        total: 2,
      });
      const res = await request(app).get('/api/venues?forTeamId=team-a').set('Authorization', bearer(stranger));
      expect(res.status).toBe(200);
      expect(res.body.data.venues).toEqual([
        expect.objectContaining({
          id: 'v-precio',
          inTeamComunas: true,
          price: { perHour: 25000, format: 'f7', note: 'Con camarines' },
        }),
        expect.objectContaining({ id: 'v-legacy', inTeamComunas: false, price: null }),
      ]);
    });

    it('la cancha archivada sigue oculta para ajenos (el precio no la expone)', async () => {
      __seedVenue({ id: 'v-arch', name: 'Archivada', ownerId: owner.id, archived: true, pricePerHour: 9000 });
      expect((await detail('v-arch', stranger)).status).toBe(404);
      const asOwner = await detail('v-arch', owner);
      expect(asOwner.status).toBe(200);
      expect(asOwner.body.data.price).toEqual({ perHour: 9000, format: null, note: null });
    });
  });

  describe('cancha incrustada en los partidos (MatchVenueView)', () => {
    it('detalle y lista de partidos traen `venue.price` (objeto o null) para los miembros', async () => {
      freezeMatchesClock();
      const { actors, scenario } = await seedProposalWorld();
      const match = seedSidedMatch(scenario, actors.proposer.id);

      const before = await request(app).get(`/api/matches/${match.id}`).set('Authorization', bearer(actors.rivalPlayer));
      expect(before.status).toBe(200);
      expect(before.body.data.venue.price).toBeNull();

      // El dueño de la cancha del escenario es `outsider`.
      const priced = await patch(scenario.venueId, { price: { perHour: 30000, format: 'f11' } }, actors.outsider);
      expect(priced.status).toBe(200);

      const after = await request(app).get(`/api/matches/${match.id}`).set('Authorization', bearer(actors.rivalPlayer));
      expect(after.body.data.venue).toEqual({
        id: scenario.venueId,
        name: 'Cancha Central',
        address: 'Av. Siempre Viva 742',
        city: 'Córdoba',
        comuna: null,
        price: { perHour: 30000, format: 'f11', note: null },
      });

      const list = await request(app).get('/api/matches?scope=all').set('Authorization', bearer(actors.proposer));
      expect(list.status).toBe(200);
      expect(list.body.data.matches[0].venue.price).toEqual({ perHour: 30000, format: 'f11', note: null });
    });
  });
});
