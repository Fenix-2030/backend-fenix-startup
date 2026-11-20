import {
  EMPTY_UPDATE_ERROR,
  validateCreateVenue,
  validateListVenuesQuery,
  validateUpdateVenue,
} from '../../../src/modules/venues/validation';

const VALID_CREATE = {
  name: 'Cancha Los Robles',
  sports: ['futbol', 'basquetbol'],
  address: 'Av. Siempre Viva 742',
  city: 'Córdoba',
  lat: -31.4,
  lng: -64.18,
  photos: ['https://cdn.example.com/f1.jpg'],
  comunaId: 'nunoa',
};

describe('validateCreateVenue (SCRUM-16, unit)', () => {
  it('acepta el payload completo y devuelve el input normalizado', () => {
    const { errors, value } = validateCreateVenue(VALID_CREATE);
    expect(errors).toEqual([]);
    expect(value).toEqual({
      name: 'Cancha Los Robles',
      sports: ['futbol', 'basquetbol'],
      address: 'Av. Siempre Viva 742',
      city: 'Córdoba',
      lat: -31.4,
      lng: -64.18,
      photos: ['https://cdn.example.com/f1.jpg'],
      comunaId: 'nunoa',
      price: null, // SCRUM-222: ausente → sin precio
    });
  });

  it('body no objeto se trata como vacío → errors por campo', () => {
    const { errors, value } = validateCreateVenue(null);
    expect(value).toBeNull();
    expect(errors.map((e) => e.field)).toEqual(
      expect.arrayContaining(['name', 'sports', 'address', 'city']),
    );
  });

  it('lat/lng: ambos null → válido (sin coordenadas)', () => {
    const { value } = validateCreateVenue({ ...VALID_CREATE, lat: null, lng: null });
    expect(value).not.toBeNull();
    expect(value?.lat).toBeNull();
    expect(value?.lng).toBeNull();
  });

  it('lat/lng: solo uno → 400 (juntos o ninguno)', () => {
    const soloLat = validateCreateVenue({ ...VALID_CREATE, lng: undefined });
    expect(soloLat.value).toBeNull();
    expect(soloLat.errors).toEqual([{ field: 'latLng', message: 'lat y lng deben enviarse juntos o ninguno' }]);

    const soloLng = validateCreateVenue({ ...VALID_CREATE, lat: null, lng: 5 });
    expect(soloLng.value).toBeNull();
    expect(soloLng.errors[0].field).toBe('latLng');
  });

  it('photos ausente → [] por default; null → inválido', () => {
    const sinFotos = validateCreateVenue({ name: 'X', sports: ['otro'], address: 'Calle 12345', city: 'Rosario', comunaId: 'macul' });
    expect(sinFotos.value?.photos).toEqual([]);

    const nullFotos = validateCreateVenue({ ...VALID_CREATE, photos: null });
    expect(nullFotos.value).toBeNull();
    expect(nullFotos.errors[0].field).toBe('photos');
  });

  it('sports con tokens del enum wire en mayúsculas es inválido (lowercase exacto)', () => {
    const { value } = validateCreateVenue({ ...VALID_CREATE, sports: ['FUTBOL'] });
    expect(value).toBeNull();
  });

  it('acumula múltiples errores por campo sin cortar en el primero', () => {
    const { errors } = validateCreateVenue({
      name: '',
      sports: [],
      address: 'ab',
      city: '',
      lat: 200,
    });
    expect(errors.map((e) => e.field)).toEqual(
      expect.arrayContaining(['name', 'sports', 'address', 'city', 'lat']),
    );
  });
});

describe('validateUpdateVenue (SCRUM-16, unit)', () => {
  it('body vacío → error field body', () => {
    const { errors, value } = validateUpdateVenue({});
    expect(value).toBeNull();
    expect(errors).toEqual([
      { field: 'body', message: EMPTY_UPDATE_ERROR },
    ]);
  });

  it('lat:null es un valor VÁLIDO (limpia el campo), no "ausente"', () => {
    const { errors, value } = validateUpdateVenue({ lat: null });
    expect(errors).toEqual([]);
    expect(value).toEqual({ lat: null });
  });

  it('lat:undefined (clave presente con undefined, no llega por HTTP/JSON) equivale a limpiar', () => {
    const { errors, value } = validateUpdateVenue({ lat: undefined });
    expect(errors).toEqual([]);
    expect(value).toEqual({ lat: null });
  });

  it('solo incluye en el value los campos presentes', () => {
    const { value } = validateUpdateVenue({ name: 'Nuevo', city: 'Rosario' });
    expect(value).toEqual({ name: 'Nuevo', city: 'Rosario' });
    expect('sports' in (value ?? {})).toBe(false);
  });

  it.each([
    { desc: 'name de 81 caracteres', patch: { name: 'a'.repeat(81) }, field: 'name' },
    { desc: 'sports repetidos', patch: { sports: ['futbol', 'futbol'] }, field: 'sports' },
    { desc: 'lat fuera de rango', patch: { lat: -91 }, field: 'lat' },
    { desc: 'photos con URL inválida', patch: { photos: ['javascript:alert(1)'] }, field: 'photos' },
  ])('patch inválido → errors por campo — $desc', ({ patch, field }) => {
    const { errors, value } = validateUpdateVenue(patch);
    expect(value).toBeNull();
    expect(errors.map((e) => e.field)).toContain(field);
  });

  it('photos: [] es válido (limpia las fotos)', () => {
    const { value } = validateUpdateVenue({ photos: [] });
    expect(value).toEqual({ photos: [] });
  });
});

describe('validateListVenuesQuery (SCRUM-16, unit)', () => {
  it('defaults: sin filtros, limit 20, offset 0, includeArchived false', () => {
    const { value } = validateListVenuesQuery({});
    expect(value).toEqual({
      city: null,
      sport: null,
      comunaId: null,
      forTeamId: null,
      includeArchived: false,
      limit: 20,
      offset: 0,
    });
  });

  it('city se trimma y el vacío se trata como ausente (leniente)', () => {
    const { value } = validateListVenuesQuery({ city: '  Cordoba  ' });
    expect(value?.city).toBe('Cordoba');

    const vacia = validateListVenuesQuery({ city: '   ' });
    expect(vacia.value?.city).toBeNull();
  });

  it('sport válido (token wire) pasa; inválido → error field sport', () => {
    const ok = validateListVenuesQuery({ sport: 'basquetbol' });
    expect(ok.value?.sport).toBe('basquetbol');

    const bad = validateListVenuesQuery({ sport: 'tenis' });
    expect(bad.value).toBeNull();
    expect(bad.errors).toEqual([
      { field: 'sport', message: 'El deporte debe ser "futbol", "basquetbol" u "otro"' },
    ]);
  });

  it('includeArchived: solo el string exacto "true" activa', () => {
    expect(validateListVenuesQuery({ includeArchived: 'true' }).value?.includeArchived).toBe(true);
    expect(validateListVenuesQuery({ includeArchived: 'false' }).value?.includeArchived).toBe(false);
    expect(validateListVenuesQuery({ includeArchived: 'banana' }).value?.includeArchived).toBe(false);
  });

  it.each([
    { desc: 'limit=0', query: { limit: '0' }, field: 'limit' },
    { desc: 'limit=51', query: { limit: '51' }, field: 'limit' },
    { desc: 'limit decimal', query: { limit: '2.5' }, field: 'limit' },
    { desc: 'limit no numérico', query: { limit: 'abc' }, field: 'limit' },
    { desc: 'limit array', query: { limit: ['2'] }, field: 'limit' },
    { desc: 'offset negativo', query: { offset: '-1' }, field: 'offset' },
    { desc: 'offset no numérico', query: { offset: 'x' }, field: 'offset' },
    { desc: 'city no string', query: { city: 42 }, field: 'city' },
    { desc: 'sport no string', query: { sport: ['futbol'] }, field: 'sport' },
  ])('query inválido → errors por campo — $desc', ({ query, field }) => {
    const { errors, value } = validateListVenuesQuery(query);
    expect(value).toBeNull();
    expect(errors.map((e) => e.field)).toContain(field);
  });

  it('limit=50 (borde superior) y offset=0 explícitos son válidos', () => {
    const { value } = validateListVenuesQuery({ limit: '50', offset: '0' });
    expect(value?.limit).toBe(50);
    expect(value?.offset).toBe(0);
  });
});

describe('validateListVenuesQuery — forma de la query (SCRUM-92, unit)', () => {
  it('param desconocido → errors[{field}] y value null, sin validar los demás valores', () => {
    const { errors, value } = validateListVenuesQuery({ foo: '1', limit: '0' });
    expect(value).toBeNull();
    expect(errors.map((e) => e.field)).toEqual(['foo']);
  });

  it('param conocido repetido (array de qs) → error en ese field', () => {
    const { errors, value } = validateListVenuesQuery({ includeArchived: ['true', 'true'] });
    expect(value).toBeNull();
    expect(errors.map((e) => e.field)).toEqual(['includeArchived']);
  });

  it('todos los params conocidos juntos siguen siendo válidos', () => {
    const { errors, value } = validateListVenuesQuery({
      city: 'Córdoba',
      sport: 'futbol',
      comunaId: 'nunoa',
      forTeamId: 'team-1',
      includeArchived: 'true',
      limit: '10',
      offset: '5',
    });
    expect(errors).toEqual([]);
    expect(value).toEqual({
      city: 'Córdoba',
      sport: 'futbol',
      comunaId: 'nunoa',
      forTeamId: 'team-1',
      includeArchived: true,
      limit: 10,
      offset: 5,
    });
  });
});
