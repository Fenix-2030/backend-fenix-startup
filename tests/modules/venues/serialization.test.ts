import { ApiError } from '../../../src/utils/httpError';
import { toVenueDetail, toVenueSummary } from '../../../src/modules/venues/serialization';

const ROW = {
  id: 'venue-1',
  name: 'Cancha Los Robles',
  sports: ['futbol', 'basquetbol'],
  address: 'Av. Siempre Viva 742',
  city: 'Córdoba',
  lat: -31.4,
  lng: -64.18,
  photos: ['https://cdn.example.com/f1.jpg'],
  archived: false,
  ownerId: 'user-1',
  comunaId: 'nunoa',
  comuna: { id: 'nunoa', nombre: 'Ñuñoa' },
  pricePerHour: null as number | null,
  priceFormat: null as string | null,
  priceNote: null as string | null,
  createdAt: new Date('2026-10-20T10:00:00.000Z'),
  updatedAt: new Date('2026-10-20T11:00:00.000Z'),
};

describe('serialization de canchas (SCRUM-16, AC-09 — tokens exactos)', () => {
  it('toVenueSummary: shape exacto con tokens wire y lat/lng number|null', () => {
    const summary = toVenueSummary(ROW);

    expect(summary).toEqual({
      id: 'venue-1',
      name: 'Cancha Los Robles',
      sports: ['futbol', 'basquetbol'],
      city: 'Córdoba',
      address: 'Av. Siempre Viva 742',
      photos: ['https://cdn.example.com/f1.jpg'],
      lat: -31.4,
      lng: -64.18,
      comuna: { id: 'nunoa', nombre: 'Ñuñoa' },
      price: null, // SCRUM-222
      createdAt: '2026-10-20T10:00:00.000Z',
    });
    expect(Object.keys(summary).sort()).toEqual(
      ['address', 'city', 'comuna', 'createdAt', 'id', 'lat', 'lng', 'name', 'photos', 'price', 'sports'].sort(),
    );
  });

  it('toVenueSummary: lat/lng null se serializan null (no se omiten)', () => {
    const summary = toVenueSummary({ ...ROW, lat: null, lng: null });
    expect(summary.lat).toBeNull();
    expect(summary.lng).toBeNull();
  });

  it('toVenueDetail: shape exacto con owner {id,nombre} (BD nombre = wire nombre; SCRUM-94: sin email)', () => {
    // Fila con campos de cuenta de más: la serialización elige campos explícitamente
    // y descarta email y passwordHash aunque vengan cargados.
    const ownerRow = { id: 'user-1', email: 'owner@fenix.app', passwordHash: 'hash', nombre: 'Dueño Cancha' };
    const detail = toVenueDetail(ROW, ownerRow);

    expect(detail).toEqual({
      id: 'venue-1',
      name: 'Cancha Los Robles',
      sports: ['futbol', 'basquetbol'],
      city: 'Córdoba',
      address: 'Av. Siempre Viva 742',
      photos: ['https://cdn.example.com/f1.jpg'],
      lat: -31.4,
      lng: -64.18,
      comuna: { id: 'nunoa', nombre: 'Ñuñoa' },
      price: null, // SCRUM-222
      archived: false,
      createdAt: '2026-10-20T10:00:00.000Z',
      updatedAt: '2026-10-20T11:00:00.000Z',
      owner: { id: 'user-1', nombre: 'Dueño Cancha' },
    });
    expect(JSON.stringify(detail)).not.toMatch(/email|passwordHash|owner@fenix\.app/);
  });

  it('toVenueDetail: owner ausente (inconsistencia de datos) → 500 ApiError defensivo', () => {
    let thrown: unknown;
    try {
      toVenueDetail(ROW, null);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).status).toBe(500);
  });

  it('el array sports conserva los tokens lower-case exactos del enum wire (futbol|basquetbol|otro)', () => {
    const summary = toVenueSummary({ ...ROW, sports: ['otro', 'futbol', 'basquetbol'] });
    expect(summary.sports).toEqual(['otro', 'futbol', 'basquetbol']);
  });
});
