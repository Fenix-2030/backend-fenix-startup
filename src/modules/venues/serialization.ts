import { ApiError } from '../../utils/httpError';
import { toComunaView, type ComunaRow, type ComunaView } from '../comunas/serialization';

/**
 * Serialización REAL de canchas — shapes EXACTOS del wire-contract congelado
 * en SCRUM-16:
 *   VenueSummary: { id, name, sports: SportToken[], city, address, photos: string[], lat, lng, createdAt }
 *   VenueDetail:  { id, name, sports, city, address, photos, lat, lng, archived, createdAt, updatedAt,
 *                   owner: { id, nombre } }
 * SCRUM-47: ambos suman `comuna: ComunaView | null` (null = cancha previa a
 * la migración, sin comuna asignada) y, SOLO en el listado con `forTeamId`,
 * VenueSummary suma `inTeamComunas: boolean` (sin forTeamId la clave se omite).
 * lat/lng se serializan como number|null. El campo de BD `User.nombre` se
 * serializa como `nombre` (a diferencia de teams, que lo mapea a `name`).
 * SCRUM-94: el owner NO expone `email` (PII de un tercero, §4.2.4); la
 * autorización de edición se resuelve en el servidor por `ownerId`.
 * SCRUM-222 (contrato de gestión deportiva §2): resumen, resumen por equipo y
 * detalle suman `price: { perHour, format, note } | null` (null = sin precio).
 */
/** SCRUM-222: precio publicado por el dueño. `perHour` en CLP enteros. */
export interface VenuePriceView {
  perHour: number;
  format: string | null;
  note: string | null;
}

export interface VenueSummaryView {
  id: string;
  name: string;
  sports: string[];
  city: string;
  address: string;
  photos: string[];
  lat: number | null;
  lng: number | null;
  comuna: ComunaView | null;
  price: VenuePriceView | null;
  createdAt: string;
}

/** VenueSummary del listado con `forTeamId` (SCRUM-47). */
export interface VenueForTeamSummaryView extends VenueSummaryView {
  inTeamComunas: boolean;
}

export interface VenueOwnerView {
  id: string;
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
  comunaId: string | null;
  pricePerHour: number | null;
  priceFormat: string | null;
  priceNote: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** SCRUM-222: columnas de precio de una fila de cancha (las 3 en null = sin precio). */
export interface VenuePriceColumns {
  pricePerHour: number | null;
  priceFormat: string | null;
  priceNote: string | null;
}

/**
 * SCRUM-222: precio de la cancha o `null` si no tiene. Manda `pricePerHour`: sin
 * precio no se expone formato ni nota (el CHECK "venues_price_check" ya lo impide
 * en la base; acá es allowlist, no se confía en la fila).
 */
export function toVenuePriceView(venue: VenuePriceColumns): VenuePriceView | null {
  if (venue.pricePerHour === null) {
    return null;
  }
  return { perHour: venue.pricePerHour, format: venue.priceFormat, note: venue.priceNote };
}

/** Fila con la comuna incluida (`include: { comuna: true }`): requerida para serializar. */
export interface VenueWithComunaRow extends VenueRow {
  comuna: ComunaRow | null;
}

export interface VenueOwnerRow {
  id: string;
  nombre: string;
}

/**
 * Comuna de la cancha. Defensivo: si hay comunaId pero no vino la relación
 * (include olvidado o inconsistencia) → 500, nunca un `null` silencioso.
 */
function venueComuna(venue: VenueWithComunaRow): ComunaView | null {
  if (venue.comunaId === null) {
    return null;
  }
  if (!venue.comuna) {
    throw new ApiError(500, 'Inconsistencia de datos: cancha sin comuna');
  }
  return toComunaView(venue.comuna);
}

export function toVenueSummary(venue: VenueWithComunaRow): VenueSummaryView {
  return {
    id: venue.id,
    name: venue.name,
    sports: venue.sports,
    city: venue.city,
    address: venue.address,
    photos: venue.photos,
    lat: venue.lat,
    lng: venue.lng,
    comuna: venueComuna(venue),
    price: toVenuePriceView(venue),
    createdAt: venue.createdAt.toISOString(),
  };
}

export function toVenueForTeamSummary(venue: VenueWithComunaRow, inTeamComunas: boolean): VenueForTeamSummaryView {
  return { ...toVenueSummary(venue), inTeamComunas };
}

export function toVenueDetail(venue: VenueWithComunaRow, owner: VenueOwnerRow | null | undefined): VenueDetailView {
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
    comuna: venueComuna(venue),
    price: toVenuePriceView(venue),
    archived: venue.archived,
    createdAt: venue.createdAt.toISOString(),
    updatedAt: venue.updatedAt.toISOString(),
    owner: { id: owner.id, nombre: owner.nombre },
  };
}

/**
 * SCRUM-24: ocupación de una cancha. Sin PII: cada bloque expone SOLO
 * `startAt`/`endAt` (ISO UTC); nunca ids de partido, equipos ni usuarios.
 */
export interface OccupancyBlockView {
  startAt: string;
  endAt: string;
}

export interface VenueOccupancyView {
  venueId: string;
  from: string;
  days: number;
  blocks: OccupancyBlockView[];
}

export function toVenueOccupancy(
  venueId: string,
  from: string,
  days: number,
  rows: readonly { startAt: Date; endAt: Date }[],
): VenueOccupancyView {
  return {
    venueId,
    from,
    days,
    blocks: rows.map((row) => ({ startAt: row.startAt.toISOString(), endAt: row.endAt.toISOString() })),
  };
}
