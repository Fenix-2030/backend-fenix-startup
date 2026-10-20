import { ApiError } from '../../utils/httpError';

/**
 * Serialización REAL de canchas — shapes EXACTOS del wire-contract congelado
 * en SCRUM-16:
 *   VenueSummary: { id, name, sports: SportToken[], city, address, photos: string[], lat, lng, createdAt }
 *   VenueDetail:  { id, name, sports, city, address, photos, lat, lng, archived, createdAt, updatedAt,
 *                   owner: { id, email, nombre } }
 * lat/lng se serializan como number|null. El campo de BD `User.nombre` se
 * serializa como `nombre` (a diferencia de teams, que lo mapea a `name`).
 */
export interface VenueSummaryView {
  id: string;
  name: string;
  sports: string[];
  city: string;
  address: string;
  photos: string[];
  lat: number | null;
  lng: number | null;
  createdAt: string;
}

export interface VenueOwnerView {
  id: string;
  email: string;
  nombre: string;
}

export interface VenueDetailView extends VenueSummaryView {
  archived: boolean;
  updatedAt: string;
  owner: VenueOwnerView;
}

export interface VenueRow {
  id: string;
  name: string;
  sports: string[];
  address: string;
  city: string;
  lat: number | null;
  lng: number | null;
  photos: string[];
  archived: boolean;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface VenueOwnerRow {
  id: string;
  email: string;
  nombre: string;
}

export function toVenueSummary(venue: VenueRow): VenueSummaryView {
  return {
    id: venue.id,
    name: venue.name,
    sports: venue.sports,
    city: venue.city,
    address: venue.address,
    photos: venue.photos,
    lat: venue.lat,
    lng: venue.lng,
    createdAt: venue.createdAt.toISOString(),
  };
}

export function toVenueDetail(venue: VenueRow, owner: VenueOwnerRow | null | undefined): VenueDetailView {
  if (!owner) {
    // Con FK ownerId → users un venue siempre tiene dueño; esto es solo
    // defensivo ante inconsistencia de datos (nunca ante request válido).
    throw new ApiError(500, 'Inconsistencia de datos: cancha sin dueño');
  }
  return {
    id: venue.id,
    name: venue.name,
    sports: venue.sports,
    city: venue.city,
    address: venue.address,
    photos: venue.photos,
    lat: venue.lat,
    lng: venue.lng,
    archived: venue.archived,
    createdAt: venue.createdAt.toISOString(),
    updatedAt: venue.updatedAt.toISOString(),
    owner: { id: owner.id, email: owner.email, nombre: owner.nombre },
  };
}
