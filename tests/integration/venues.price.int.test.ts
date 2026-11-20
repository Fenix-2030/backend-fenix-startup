import request from 'supertest';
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
import { PRICE_NOTE_OFFENSIVE_MESSAGE } from '../../src/modules/venues/service';

/**
 * SCRUM-222 (contrato de gestión deportiva §2) contra PostgreSQL REAL:
 * migración `venue_price` (3 columnas nullable + CHECK de coherencia y rango),
 * canchas existentes en nulo, crear/editar/quitar el precio, autorización (solo
 * el dueño), las vistas (resumen, resumen por equipo, detalle y la cancha
 * incrustada en los partidos) y ediciones concurrentes del precio.
 */
const ITERATIONS = 15;
const CHECK_NAME = 'venues_price_check';
const VALID_CREATE = {
  name: 'Cancha Nueva',
  sports: ['futbol'],
  address: 'Av. Siempre Viva 742',
  city: 'Santiago',
  comunaId: 'nunoa',
};
const FULL_PRICE = { perHour: 25000, format: 'f7', note: 'Con camarines' };

interface PriceColumns {
  pricePerHour: number | null;
  priceFormat: string | null;
  priceNote: string | null;
}

const NO_PRICE: PriceColumns = { pricePerHour: null, priceFormat: null, priceNote: null };

/** SQLSTATE de un error de Prisma 7 + adapter-pg (ORM `P2039` o raw `P2010`). */
function sqlState(err: unknown): string | undefined {
  const meta = (err as { meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } }).meta;
  return meta?.driverAdapterError?.cause?.originalCode ?? meta?.code;
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  throw new Error('se esperaba un error y no hubo');
}

describeIntegration('Precio de la cancha (SCRUM-222, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;
  /** Dueño de la cancha de `seedWorld` (creada SIN columnas de precio, como el código anterior). */
  let owner: IntUser;

  beforeEach(async () => {
    await resetDatabase();
    world = await seedWorld();
    owner = world.outsider;
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function post(user: IntUser, body: Record<string, unknown>): request.Test {
    return request(app).post('/api/venues').set('Authorization', bearerFor(user)).send(body);
  }

  function patch(user: IntUser, venueId: string, body: Record<string, unknown>): request.Test {
    return request(app).patch(`/api/venues/${venueId}`).set('Authorization', bearerFor(user)).send(body);
  }

  function detail(user: IntUser, venueId: string): request.Test {
    return request(app).get(`/api/venues/${venueId}`).set('Authorization', bearerFor(user));
  }

  function columnsOf(venueId: string): Promise<PriceColumns> {
    return prisma.venue.findUniqueOrThrow({
      where: { id: venueId },
      select: { pricePerHour: true, priceFormat: true, priceNote: true },
    });
  }

  /** UPDATE directo de las columnas (sin pasar por la app) para probar el CHECK. */
  function rawSetPrice(venueId: string, columns: PriceColumns): Promise<unknown> {
    return prisma.venue.update({ where: { id: venueId }, data: columns });
  }

  describe('AC1 · migración aditiva con CHECK de coherencia y rango', () => {
    it('la migración está registrada y aplicada', async () => {
      const rows = await prisma.$queryRaw<{ migration_name: string; finished_at: Date | null }[]>`
        SELECT migration_name, finished_at FROM "_prisma_migrations" WHERE migration_name LIKE '%_venue_price'`;
      expect(rows).toHaveLength(1);
      expect(rows[0].finished_at).not.toBeNull();
    });

    it('las 3 columnas son nullable y sin default; existe el CHECK validado', async () => {
      const columns = await prisma.$queryRaw<
        { column_name: string; data_type: string; is_nullable: string; column_default: string | null }[]
      >`
        SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'venues' AND column_name IN ('pricePerHour', 'priceFormat', 'priceNote')
        ORDER BY column_name`;
      expect(columns).toEqual([
        { column_name: 'priceFormat', data_type: 'text', is_nullable: 'YES', column_default: null },
        { column_name: 'priceNote', data_type: 'text', is_nullable: 'YES', column_default: null },
        { column_name: 'pricePerHour', data_type: 'integer', is_nullable: 'YES', column_default: null },
      ]);

      const checks = await prisma.$queryRaw<{ convalidated: boolean }[]>`
        SELECT convalidated FROM pg_constraint WHERE conname = ${CHECK_NAME} AND contype = 'c'`;
      expect(checks).toEqual([{ convalidated: true }]);
    });

    it.each<[string, PriceColumns]>([
      ['sin precio', NO_PRICE],
      ['solo precio (mínimo)', { pricePerHour: 1, priceFormat: null, priceNote: null }],
      ['precio máximo + formato', { pricePerHour: 1_000_000, priceFormat: 'f11', priceNote: null }],
      ['precio + nota de 80', { pricePerHour: 25000, priceFormat: null, priceNote: 'a'.repeat(80) }],
      ['precio + formato + nota', { pricePerHour: 25000, priceFormat: 'f5', priceNote: 'Con camarines' }],
    ])('el CHECK acepta: %s', async (_name, columns) => {
      await rawSetPrice(world.venueId, columns);
      expect(await columnsOf(world.venueId)).toEqual(columns);
    });

    it.each<[string, PriceColumns]>([
      ['formato sin precio', { pricePerHour: null, priceFormat: 'f7', priceNote: null }],
      ['nota sin precio', { pricePerHour: null, priceFormat: null, priceNote: 'Con camarines' }],
      ['precio 0', { pricePerHour: 0, priceFormat: null, priceNote: null }],
      ['precio negativo', { pricePerHour: -1, priceFormat: null, priceNote: null }],
      ['precio sobre el tope', { pricePerHour: 1_000_001, priceFormat: null, priceNote: null }],
      ['token de formato inválido', { pricePerHour: 25000, priceFormat: 'f9', priceNote: null }],
      ['token en mayúscula', { pricePerHour: 25000, priceFormat: 'F7', priceNote: null }],
      ['nota vacía', { pricePerHour: 25000, priceFormat: null, priceNote: '' }],
      ['nota en blanco', { pricePerHour: 25000, priceFormat: null, priceNote: '   ' }],
      ['nota de 81', { pricePerHour: 25000, priceFormat: null, priceNote: 'a'.repeat(81) }],
    ])('el CHECK rechaza (23514): %s', async (_name, columns) => {
      const err = await captureError(() => rawSetPrice(world.venueId, columns));
      expect(sqlState(err)).toBe('23514');
      expect(await columnsOf(world.venueId)).toEqual(NO_PRICE);
    });

    it('quitar solo el precio dejando formato y nota (lo que el servicio nunca hace) → 23514', async () => {
      await rawSetPrice(world.venueId, { pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' });
      const err = await captureError(() =>
        prisma.venue.update({ where: { id: world.venueId }, data: { pricePerHour: null } }),
      );
      expect(sqlState(err)).toBe('23514');
      expect((await columnsOf(world.venueId)).pricePerHour).toBe(25000);
    });
  });

  describe('AC1 y AC3 · canchas existentes (precio en nulo) siguen funcionando', () => {
    it('una cancha creada sin las columnas queda en NULL y sale con `price: null` en todas las vistas', async () => {
      expect(await columnsOf(world.venueId)).toEqual(NO_PRICE);

      const asStranger = await detail(world.proposer, world.venueId);
      expect(asStranger.status).toBe(200);
      expect(asStranger.body.data.price).toBeNull();
      expect(Object.keys(asStranger.body.data)).toContain('price');

      const list = await request(app).get('/api/venues').set('Authorization', bearerFor(world.proposer));
      expect(list.status).toBe(200);
      expect(list.body.data.venues).toEqual([expect.objectContaining({ id: world.venueId, price: null })]);

      const forTeam = await request(app)
        .get(`/api/venues?forTeamId=${world.proposerTeamId}`)
        .set('Authorization', bearerFor(world.proposer));
      expect(forTeam.status).toBe(200);
      expect(forTeam.body.data.venues).toEqual([
        expect.objectContaining({ id: world.venueId, price: null, inTeamComunas: false }),
      ]);
    });

    it('editar y archivar una cancha existente sin tocar el precio sigue igual', async () => {
      const renamed = await patch(owner, world.venueId, { name: 'Cancha renombrada', lat: -33.45, lng: -70.66 });
      expect(renamed.status).toBe(200);
      expect(renamed.body.data).toMatchObject({ name: 'Cancha renombrada', lat: -33.45, lng: -70.66, price: null });
      expect(await columnsOf(world.venueId)).toEqual(NO_PRICE);

      const archived = await request(app).delete(`/api/venues/${world.venueId}`).set('Authorization', bearerFor(owner));
      expect(archived.status).toBe(204);
      const asOwner = await detail(owner, world.venueId);
      expect(asOwner.status).toBe(200);
      expect(asOwner.body.data).toMatchObject({ archived: true, price: null });
    });

    it('un cliente actual (POST sin `price`) crea la cancha sin precio', async () => {
      const res = await post(world.proposer, VALID_CREATE);
      expect(res.status).toBe(201);
      expect(res.body.data.price).toBeNull();
      expect(await columnsOf(res.body.data.id)).toEqual(NO_PRICE);
    });

    it('proponer y ver un partido en una cancha sin precio sigue funcionando (`venue.price: null`)', async () => {
      const matchId = await insertMatch(world);
      const res = await request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.rivalPlayer));
      expect(res.status).toBe(200);
      expect(res.body.data.venue).toEqual({
        id: world.venueId,
        name: 'Cancha Int',
        address: 'Calle 1',
        city: 'Córdoba',
        comuna: null,
        price: null,
      });
    });
  });

  describe('AC2 · POST /api/venues', () => {
    it('con precio completo → 201; se guardan las 3 columnas y el detalle lo devuelve', async () => {
      const res = await post(world.proposer, { ...VALID_CREATE, price: { ...FULL_PRICE, note: '  Con camarines  ' } });
      expect(res.status).toBe(201);
      expect(res.body.data.price).toEqual(FULL_PRICE);
      expect(await columnsOf(res.body.data.id)).toEqual({
        pricePerHour: 25000,
        priceFormat: 'f7',
        priceNote: 'Con camarines',
      });
    });

    it('límites del rango: 1 y 1.000.000 entran; 0 y 1.000.001 → 400 sin crear nada', async () => {
      for (const perHour of [1, 1_000_000]) {
        const ok = await post(world.proposer, { ...VALID_CREATE, name: `Cancha ${perHour}`, price: { perHour } });
        expect(ok.status).toBe(201);
        expect(ok.body.data.price).toEqual({ perHour, format: null, note: null });
      }
      const before = await prisma.venue.count();
      for (const perHour of [0, 1_000_001, 25000.5, '25000']) {
        const bad = await post(world.proposer, { ...VALID_CREATE, price: { perHour } });
        expect(bad.status).toBe(400);
        expect(bad.body.errors.map((e: { field: string }) => e.field)).toEqual(['price.perHour']);
      }
      expect(await prisma.venue.count()).toBe(before);
    });

    it('nota: 80 caracteres entran (contados en code points); 81, vacía o con NUL → 400', async () => {
      const ok = await post(world.proposer, { ...VALID_CREATE, price: { perHour: 25000, note: '⚽'.repeat(80) } });
      expect(ok.status).toBe(201);
      expect((await columnsOf(ok.body.data.id)).priceNote).toBe('⚽'.repeat(80));

      const before = await prisma.venue.count();
      for (const note of ['a'.repeat(81), '   ', 'con\u0000nulo']) {
        const bad = await post(world.proposer, { ...VALID_CREATE, price: { perHour: 25000, note } });
        expect(bad.status).toBe(400);
        expect(bad.body.errors.map((e: { field: string }) => e.field)).toEqual(['price.note']);
      }
      expect(await prisma.venue.count()).toBe(before);
    });

    it('nota ofensiva → 422 OFFENSIVE_CONTENT en `errors[0].code` y no se crea la cancha', async () => {
      const before = await prisma.venue.count();
      const res = await post(world.proposer, { ...VALID_CREATE, price: { perHour: 25000, note: 'Cancha de un saco de wea' } });
      expect(res.status).toBe(422);
      expect(res.body.errors).toEqual([
        { field: 'price.note', code: 'OFFENSIVE_CONTENT', message: PRICE_NOTE_OFFENSIVE_MESSAGE },
      ]);
      expect(await prisma.venue.count()).toBe(before);
    });

    it('clave desconocida dentro de `price` o formato inválido → 400', async () => {
      const unknown = await post(world.proposer, { ...VALID_CREATE, price: { perHour: 25000, moneda: 'USD' } });
      expect(unknown.status).toBe(400);
      expect(unknown.body.errors.map((e: { field: string }) => e.field)).toEqual(['price.moneda']);

      const format = await post(world.proposer, { ...VALID_CREATE, price: { perHour: 25000, format: 'F7' } });
      expect(format.status).toBe(400);
      expect(format.body.errors.map((e: { field: string }) => e.field)).toEqual(['price.format']);
    });
  });

  describe('AC2 · PATCH /api/venues/:venueId', () => {
    it('el dueño pone, reemplaza y quita el precio de una cancha existente', async () => {
      const set = await patch(owner, world.venueId, { price: FULL_PRICE });
      expect(set.status).toBe(200);
      expect(set.body.data.price).toEqual(FULL_PRICE);
      expect(await columnsOf(world.venueId)).toEqual({
        pricePerHour: 25000,
        priceFormat: 'f7',
        priceNote: 'Con camarines',
      });

      // El objeto reemplaza el precio completo: formato y nota anteriores no sobreviven.
      const replaced = await patch(owner, world.venueId, { price: { perHour: 30000 } });
      expect(replaced.status).toBe(200);
      expect(replaced.body.data.price).toEqual({ perHour: 30000, format: null, note: null });
      expect(await columnsOf(world.venueId)).toEqual({ pricePerHour: 30000, priceFormat: null, priceNote: null });

      const removed = await patch(owner, world.venueId, { price: null });
      expect(removed.status).toBe(200);
      expect(removed.body.data.price).toBeNull();
      expect(await columnsOf(world.venueId)).toEqual(NO_PRICE);
    });

    it('un PATCH de otros campos no toca el precio guardado', async () => {
      await rawSetPrice(world.venueId, { pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' });
      const res = await patch(owner, world.venueId, { name: 'Otro nombre', comunaId: 'macul' });
      expect(res.status).toBe(200);
      expect(res.body.data.price).toEqual(FULL_PRICE);
    });

    it('solo el dueño: otro usuario 403 (poner y quitar), sin token 401; nada cambia', async () => {
      await rawSetPrice(world.venueId, { pricePerHour: 25000, priceFormat: null, priceNote: null });

      const set = await patch(world.proposer, world.venueId, { price: { perHour: 1 } });
      expect(set.status).toBe(403);
      const removal = await patch(world.rivalCaptain, world.venueId, { price: null });
      expect(removal.status).toBe(403);
      const anonymous = await request(app).patch(`/api/venues/${world.venueId}`).send({ price: null });
      expect(anonymous.status).toBe(401);

      expect((await columnsOf(world.venueId)).pricePerHour).toBe(25000);
    });

    it('cancha archivada: ajeno 404 (como inexistente), dueño 409; el precio no cambia', async () => {
      await prisma.venue.update({ where: { id: world.venueId }, data: { archived: true } });

      const asStranger = await patch(world.proposer, world.venueId, { price: { perHour: 1000 } });
      const missing = await patch(world.proposer, 'no-existe', { price: { perHour: 1000 } });
      expect(asStranger.status).toBe(404);
      expect(asStranger.body).toEqual(missing.body);

      const asOwner = await patch(owner, world.venueId, { price: { perHour: 1000 } });
      expect(asOwner.status).toBe(409);
      expect(await columnsOf(world.venueId)).toEqual(NO_PRICE);
    });

    it('validación y 422: el precio guardado y los otros campos del body no cambian', async () => {
      await rawSetPrice(world.venueId, { pricePerHour: 25000, priceFormat: 'f7', priceNote: null });

      const invalid = await patch(owner, world.venueId, { name: 'No debe quedar', price: { perHour: 0 } });
      expect(invalid.status).toBe(400);
      const offensive = await patch(owner, world.venueId, {
        name: 'No debe quedar',
        price: { perHour: 30000, note: 'Cancha de un saco de wea' },
      });
      expect(offensive.status).toBe(422);
      expect(offensive.body.errors[0].code).toBe('OFFENSIVE_CONTENT');

      const row = await prisma.venue.findUniqueOrThrow({ where: { id: world.venueId } });
      expect(row.name).toBe('Cancha Int');
      expect(await columnsOf(world.venueId)).toEqual({ pricePerHour: 25000, priceFormat: 'f7', priceNote: null });
    });
  });

  describe('AC3 · vistas', () => {
    it('resumen, resumen por equipo y detalle traen el precio para cualquier usuario', async () => {
      await patch(owner, world.venueId, { price: FULL_PRICE });

      const asStranger = await detail(world.rivalPlayer, world.venueId);
      expect(asStranger.body.data.price).toEqual(FULL_PRICE);

      const list = await request(app).get('/api/venues').set('Authorization', bearerFor(world.rivalPlayer));
      expect(list.body.data.venues).toEqual([expect.objectContaining({ id: world.venueId, price: FULL_PRICE })]);

      const forTeam = await request(app)
        .get(`/api/venues?forTeamId=${world.rivalTeamId}`)
        .set('Authorization', bearerFor(world.rivalPlayer));
      expect(forTeam.status).toBe(200);
      expect(forTeam.body.data.venues).toEqual([expect.objectContaining({ id: world.venueId, price: FULL_PRICE })]);
    });

    it('la cancha incrustada en los partidos (detalle y lista) trae el mismo `price`', async () => {
      const matchId = await insertMatch(world);
      await patch(owner, world.venueId, { price: { perHour: 30000, format: 'f11' } });
      const expected = { perHour: 30000, format: 'f11', note: null };

      const one = await request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.rivalPlayer));
      expect(one.status).toBe(200);
      expect(one.body.data.venue.price).toEqual(expected);

      const list = await request(app).get('/api/matches?scope=all').set('Authorization', bearerFor(world.proposer));
      expect(list.status).toBe(200);
      expect(list.body.data.matches.map((m: { venue: { price: unknown } }) => m.venue.price)).toEqual([expected]);

      await patch(owner, world.venueId, { price: null });
      const after = await request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.rivalPlayer));
      expect(after.body.data.venue.price).toBeNull();
    });
  });

  describe('ediciones concurrentes del precio (las 3 columnas viajan en un solo UPDATE)', () => {
    it(`poner A, poner B y quitar a la vez, ${ITERATIONS} veces: todo 200 y la fila queda con UNO de los tres, entero`, async () => {
      const a: PriceColumns = { pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' };
      const b: PriceColumns = { pricePerHour: 40000, priceFormat: null, priceNote: null };
      for (let i = 0; i < ITERATIONS; i += 1) {
        const results = await Promise.all([
          patch(owner, world.venueId, { price: FULL_PRICE }),
          patch(owner, world.venueId, { price: { perHour: 40000 } }),
          patch(owner, world.venueId, { price: null }),
        ]);
        expect(results.map((res) => res.status)).toEqual([200, 200, 200]);
        // Nunca una mezcla (p. ej. precio de B con el formato de A, o formato sin precio).
        expect([a, b, NO_PRICE]).toContainEqual(await columnsOf(world.venueId));
      }
    });

    it('si la cancha se archiva entre la lectura y la escritura, el precio no se guarda (409)', async () => {
      // Determinista (técnica de venues.patchRace): el DELETE "cae" justo antes del updateMany real.
      const realUpdate = prisma.venue.update.bind(prisma.venue);
      const realUpdateMany = prisma.venue.updateMany.bind(prisma.venue);
      let writes = 0;
      jest.spyOn(prisma.venue, 'updateMany').mockImplementation((async (args: Parameters<typeof realUpdateMany>[0]) => {
        writes += 1;
        if (writes === 1) {
          await realUpdate({ where: { id: world.venueId }, data: { archived: true } });
        }
        return realUpdateMany(args);
      }) as unknown as typeof prisma.venue.updateMany);
      try {
        const res = await patch(owner, world.venueId, { price: FULL_PRICE });
        expect(res.status).toBe(409);
      } finally {
        jest.restoreAllMocks();
      }
      expect(writes).toBe(1);
      expect(await columnsOf(world.venueId)).toEqual(NO_PRICE);
    });
  });
});
