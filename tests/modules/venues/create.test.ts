import request from 'supertest';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __storedVenues } from '../../helpers/prismaMock';

const VALID_BODY = {
  name: 'Cancha Los Robles',
  sports: ['futbol', 'basquetbol'],
  address: 'Av. Siempre Viva 742',
  city: 'Córdoba',
  lat: -31.4,
  lng: -64.18,
  photos: ['https://cdn.example.com/f1.jpg'],
  comunaId: 'nunoa',
};

describe('POST /api/venues (SCRUM-16, AC-01/AC-02)', () => {
  let app: ReturnType<typeof createTestApp>;
  let owner: TestUser;

  beforeEach(async () => {
    __resetMockPrisma();
    app = createTestApp();
    owner = await seedUser('owner@fenix.app', 'Dueño Cancha');
  });

  it('AC-01: crea la cancha y responde 201 con el creador como owner (envelope success)', async () => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send(VALID_BODY);

    expect(res.status).toBe(201);
    expect(res.body.status).toBe('success');
    const venue = res.body.data;
    expect(typeof venue.id).toBe('string');
    expect(venue.name).toBe('Cancha Los Robles');
    expect(venue.sports).toEqual(['futbol', 'basquetbol']);
    expect(venue.address).toBe('Av. Siempre Viva 742');
    expect(venue.city).toBe('Córdoba');
    expect(venue.lat).toBe(-31.4);
    expect(venue.lng).toBe(-64.18);
    expect(venue.photos).toEqual(['https://cdn.example.com/f1.jpg']);
    expect(venue.comuna).toEqual({ id: 'nunoa', nombre: 'Ñuñoa' });
    expect(venue.archived).toBe(false);
    expect(venue.createdAt).toEqual(expect.any(String));
    expect(venue.updatedAt).toEqual(expect.any(String));
    expect(venue.owner).toEqual({ id: owner.id, email: owner.email, nombre: owner.nombre });
  });

  it('AC-01: sin lat/lng ni photos crea con lat/lng null y photos []', async () => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send({ name: 'Cancha Simple', sports: ['otro'], address: 'Calle Falsa 123', city: 'Rosario', comunaId: 'macul' });

    expect(res.status).toBe(201);
    expect(res.body.data.lat).toBeNull();
    expect(res.body.data.lng).toBeNull();
    expect(res.body.data.photos).toEqual([]);
  });

  it('AC-01: conserva el orden de sports enviado y acepta 1..3 tokens del enum wire', async () => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send({
        name: 'Triple Deporte',
        sports: ['basquetbol', 'otro', 'futbol'],
        address: 'Av. Uno 12345',
        city: 'La Plata',
        comunaId: 'santiago',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.sports).toEqual(['basquetbol', 'otro', 'futbol']);
  });

  it('recorta name/address/city con trim y guarda los valores recortados', async () => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send({
        name: '  Los Robles  ',
        sports: ['futbol'],
        address: '  Av. Siempre Viva 742  ',
        city: '  Córdoba  ',
        comunaId: 'nunoa',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.name).toBe('Los Robles');
    expect(res.body.data.address).toBe('Av. Siempre Viva 742');
    expect(res.body.data.city).toBe('Córdoba');
  });

  it.each([
    { desc: 'name vacío', body: { ...VALID_BODY, name: '' }, field: 'name' },
    { desc: 'name solo espacios', body: { ...VALID_BODY, name: '   ' }, field: 'name' },
    { desc: 'name con 81 caracteres', body: { ...VALID_BODY, name: 'a'.repeat(81) }, field: 'name' },
    { desc: 'name no string', body: { ...VALID_BODY, name: 42 }, field: 'name' },
    { desc: 'sports vacío', body: { ...VALID_BODY, sports: [] }, field: 'sports' },
    { desc: 'sports con token inválido (tenis)', body: { ...VALID_BODY, sports: ['futbol', 'tenis'] }, field: 'sports' },
    { desc: 'sports con token en mayúsculas (enum wire es lowercase exacto)', body: { ...VALID_BODY, sports: ['FUTBOL'] }, field: 'sports' },
    { desc: 'sports con repetidos', body: { ...VALID_BODY, sports: ['futbol', 'futbol'] }, field: 'sports' },
    { desc: 'sports con 4 elementos', body: { ...VALID_BODY, sports: ['futbol', 'basquetbol', 'otro', 'futbol'] }, field: 'sports' },
    { desc: 'sports ausente', body: { name: VALID_BODY.name, address: VALID_BODY.address, city: VALID_BODY.city, comunaId: VALID_BODY.comunaId }, field: 'sports' },
    { desc: 'sports no array', body: { ...VALID_BODY, sports: 'futbol' }, field: 'sports' },
    { desc: 'address con 4 caracteres', body: { ...VALID_BODY, address: 'abcd' }, field: 'address' },
    { desc: 'address con 201 caracteres', body: { ...VALID_BODY, address: 'a'.repeat(201) }, field: 'address' },
    { desc: 'city vacía', body: { ...VALID_BODY, city: '' }, field: 'city' },
    { desc: 'lat sin lng', body: { ...VALID_BODY, lng: undefined }, field: 'latLng' },
    { desc: 'lng sin lat', body: { ...VALID_BODY, lat: undefined }, field: 'latLng' },
    { desc: 'lat fuera de rango (91)', body: { ...VALID_BODY, lat: 91 }, field: 'lat' },
    { desc: 'lat fuera de rango (-91)', body: { ...VALID_BODY, lat: -91 }, field: 'lat' },
    { desc: 'lng fuera de rango (181)', body: { ...VALID_BODY, lng: 181 }, field: 'lng' },
    { desc: 'lat no numérico', body: { ...VALID_BODY, lat: 'x' }, field: 'lat' },
    { desc: 'photos con 6 URLs', body: { ...VALID_BODY, photos: Array.from({ length: 6 }, (_, i) => `https://cdn.example.com/f${i}.jpg`) }, field: 'photos' },
    { desc: 'photo sin protocolo http/https (ftp)', body: { ...VALID_BODY, photos: ['ftp://cdn.example.com/f1.jpg'] }, field: 'photos' },
    { desc: 'photo con URL inválida', body: { ...VALID_BODY, photos: ['not-a-url'] }, field: 'photos' },
    { desc: 'photo con más de 2048 caracteres', body: { ...VALID_BODY, photos: [`https://cdn.example.com/${'a'.repeat(2048)}`] }, field: 'photos' },
    { desc: 'photos no array', body: { ...VALID_BODY, photos: 'https://cdn.example.com/f1.jpg' }, field: 'photos' },
  ])('AC-02: 400 con errors[] (field=$field) y NO se crea fila — $desc', async ({ body, field }) => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send(body);

    expect(res.status).toBe(400);
    expect(res.body.status).toBe('error');
    expect(res.body.message).toBe('Datos de cancha inválidos');
    expect(res.body.errors).toEqual(
      expect.arrayContaining([expect.objectContaining({ field })]),
    );
    expect(__storedVenues()).toHaveLength(0);
  });

  it('AC-02: acumula errors por campo cuando fallan varios a la vez', async () => {
    const res = await request(app)
      .post('/api/venues')
      .set('Authorization', bearer(owner))
      .send({ name: '', sports: ['tenis'], address: 'ab', city: '' });

    expect(res.status).toBe(400);
    const fields = (res.body.errors as { field: string }[]).map((e) => e.field);
    expect(fields).toEqual(expect.arrayContaining(['name', 'sports', 'address', 'city']));
    expect(__storedVenues()).toHaveLength(0);
  });
});
