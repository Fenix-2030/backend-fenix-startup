import { prisma } from '../../config/prisma';
import { ApiError } from '../../utils/httpError';
import { addCalendarDays, formatCalendarDate, startOfSantiagoDay } from '../../utils/santiagoDate';
import { resolveComunas } from '../comunas/service';
import { containsOffensiveContent } from '../posts/profanity';
import {
  toVenueDetail,
  toVenueForTeamSummary,
  toVenueOccupancy,
  toVenueSummary,
  type VenueDetailView,
  type VenueOccupancyView,
  type VenueForTeamSummaryView,
  type VenueRow,
  type VenueSummaryView,
} from './serialization';
import { findTeamVenuePage } from './teamOrderQuery';
import {
  COMUNA_ID_FIELD,
  LAT_LNG_TOGETHER_ERROR,
  QUERY_INVALID_MESSAGE,
  VENUE_INVALID_MESSAGE,
  type CreateVenueInput,
  type ListVenuesQuery,
  type OccupancyQuery,
  type UpdateVenueInput,
  type VenuePriceInput,
} from './validation';

const VENUE_NOT_FOUND_MESSAGE = 'Cancha no encontrada';

export interface VenueSharePreview {
  id: string;
  name: string;
  sports: string[];
  address: string;
  city: string;
  photos: string[];
}
const NOT_OWNER_MESSAGE = 'Solo el dueño de la cancha puede realizar esta acción';
const VENUE_ARCHIVED_MESSAGE = 'La cancha está archivada';
const VENUE_CHANGED_MESSAGE = 'La cancha cambió, intenta de nuevo';
const TEAM_NOT_FOUND_MESSAGE = 'Equipo no encontrado';
/** SCRUM-222: mismo código que el muro (contrato §2); va en `errors[0].code`. */
export const OFFENSIVE_CONTENT_CODE = 'OFFENSIVE_CONTENT';
export const PRICE_NOTE_OFFENSIVE_MESSAGE = 'Ese detalle no se puede publicar. Escríbelo con respeto, sin insultos.';
export const PRICE_NOTE_FIELD = 'price.note';

/** SCRUM-24: tope defensivo de bloques (la ventana de ≤ 14 días acota el volumen). */
export const OCCUPANCY_MAX_BLOCKS = 500;

/** Toda lectura que se serializa trae la comuna (SCRUM-47). */
const WITH_COMUNA = { comuna: true } as const;

export interface VenueListResult {
  venues: VenueSummaryView[] | VenueForTeamSummaryView[];
  total: number;
  limit: number;
  offset: number;
}

/**
 * Normaliza para búsqueda de ciudad: minúsculas + pliegue de acentos
 * ('Córdoba' → 'cordoba'). El filtro `?city` es case- y accent-insensitive
 * (AC-03 exige que `?city=Cordoba` matchee canchas de 'Córdoba'; el ILIKE de
 * Postgres es solo case-insensitive y no pliega acentos). Se aplica en app
 * sobre el resultado ya filtrado por SQL — el volumen MVP no lo justifica
 * (nota del ticket: FTS/unaccent = issue futuro).
 */
export function normalizeCity(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

/**
 * SCRUM-222: el detalle del precio pasa por el MISMO filtro de contenido ofensivo
 * que las publicaciones del muro (posts/profanity). 422 OFFENSIVE_CONTENT, sin
 * decir qué palabra gatilló el bloqueo. Es una función pura del body: se evalúa
 * antes de leer la cancha, como en el muro (400 → 422 → autorización).
 */
function assertPriceNoteNotOffensive(price: VenuePriceInput | null | undefined): void {
  if (price && price.note !== null && containsOffensiveContent(price.note)) {
    throw new ApiError(422, PRICE_NOTE_OFFENSIVE_MESSAGE, [
      { field: PRICE_NOTE_FIELD, code: OFFENSIVE_CONTENT_CODE, message: PRICE_NOTE_OFFENSIVE_MESSAGE },
    ]);
  }
}

/**
 * SCRUM-222: `price` del body → las 3 columnas, SIEMPRE juntas (objeto = reemplaza
 * el precio completo; null = las 3 en NULL). Al ir en un solo INSERT/UPDATE, dos
 * ediciones concurrentes no pueden dejar una mezcla que viole "venues_price_check".
 */
function priceColumns(price: VenuePriceInput | null): {
  pricePerHour: number | null;
  priceFormat: string | null;
  priceNote: string | null;
} {
  if (price === null) {
    return { pricePerHour: null, priceFormat: null, priceNote: null };
  }
  return { pricePerHour: price.perHour, priceFormat: price.format, priceNote: price.note };
}

/** 400 `errors[{ field: 'comunaId', message: 'Comuna inválida: <id>' }]` si no está en el catálogo. */
async function assertComunaExists(comunaId: string, invalidMessage: string): Promise<void> {
  await resolveComunas(prisma, [comunaId], invalidMessage, COMUNA_ID_FIELD);
}

/**
 * Servicio de canchas (SCRUM-16). Reglas de autorización (MVP):
 * - Cualquier usuario autenticado registra canchas; el creador queda como owner.
 * - Lectura: cualquiera ve canchas no archivadas; las archivadas solo su owner
 *   (detalle) o vía includeArchived=true (listado, solo propias).
 * - Solo el owner edita/archiva. No-owner en mutación → 403.
 * - No existe o archivada ajena → 404 plano (sin leak de existencia).
 * - Soft-delete: DELETE marca archived=true, nunca borra la fila.
 * - SCRUM-47: la comuna debe existir en el catálogo (400 'Comuna inválida: <id>'
 *   en el campo `comunaId`), verificado ANTES de escribir.
 * - SCRUM-222: el precio lo pone, cambia y quita solo el dueño (mismas reglas que
 *   el resto de la edición); cualquiera que ve la cancha ve su precio.
 */
/**
 * SCRUM-33 (6): del dueño solo se leen los campos que se serializan; nunca se
 * carga `passwordHash` ni otros datos de la cuenta en memoria.
 * SCRUM-94: tampoco el `email` (no se serializa a terceros).
 */
const OWNER_SELECT = { id: true, nombre: true } as const;

export class VenuesService {
  /** Crea la cancha con ownerId = usuario autenticado y devuelve el detalle. */
  async create(input: CreateVenueInput, userId: string): Promise<VenueDetailView> {
    assertPriceNoteNotOffensive(input.price);
    await assertComunaExists(input.comunaId, VENUE_INVALID_MESSAGE);
    const created = await prisma.venue.create({
      data: {
        name: input.name,
        sports: input.sports,
        address: input.address,
        city: input.city,
        lat: input.lat,
        lng: input.lng,
        photos: input.photos,
        comunaId: input.comunaId,
        ownerId: userId,
        ...priceColumns(input.price),
      },
    });
    return this.getDetail(userId, created.id);
  }

  /**
   * Listado filtrado y paginado, createdAt desc. Sin includeArchived: solo
   * canchas no archivadas (de cualquier dueño). Con includeArchived: además
   * las archivadas PROPIAS (las ajenas nunca se listan).
   * SCRUM-47: `comunaId` filtra (400 si no está en el catálogo) y `forTeamId`
   * delega en listForTeam (orden por comunas del equipo, en SQL).
   */
  async list(query: ListVenuesQuery, userId: string): Promise<VenueListResult> {
    if (query.comunaId !== null) {
      await assertComunaExists(query.comunaId, QUERY_INVALID_MESSAGE);
    }
    if (query.forTeamId !== null) {
      return this.listForTeam(query, query.forTeamId, userId);
    }
    // Filtros exactos se resuelven en SQL; el contains de city (case+accent
    // insensitive) se aplica en app sobre el resultado (ver normalizeCity).
    const filters: Record<string, unknown>[] = [];
    if (query.includeArchived) {
      filters.push({ OR: [{ archived: false }, { ownerId: userId }] });
    } else {
      filters.push({ archived: false });
    }
    if (query.sport !== null) {
      // String[] de Postgres: sin tabla join para el MVP (contrato congelado).
      filters.push({ sports: { has: query.sport } });
    }
    if (query.comunaId !== null) {
      filters.push({ comunaId: query.comunaId });
    }
    const where = filters.length > 0 ? { AND: filters } : {};
    const rows = await prisma.venue.findMany({
      where,
      // Desempate por id (review SCRUM-47): mismo orden determinístico que la ruta forTeamId.
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      include: WITH_COMUNA,
    });
    const needle = query.city !== null ? normalizeCity(query.city) : null;
    const filtered =
      needle === null
        ? rows
        : rows.filter((venue) => normalizeCity(venue.city).includes(needle));
    const total = filtered.length;
    const page = filtered.slice(query.offset, query.offset + query.limit);
    return {
      venues: page.map(toVenueSummary),
      total,
      limit: query.limit,
      offset: query.offset,
    };
  }

  /**
   * Listado con `forTeamId` (SCRUM-47). El usuario debe ser miembro (cualquier
   * rol) de un equipo ACTIVO; si no → 404 plano (sin leak de existencia).
   * Filtro, orden (comunas del equipo primero; dentro de cada grupo el orden
   * actual, createdAt desc) y paginación van en SQL (findTeamVenuePage); acá
   * solo se cargan las filas de la página por id y se respeta ese orden.
   */
  private async listForTeam(query: ListVenuesQuery, teamId: string, userId: string): Promise<VenueListResult> {
    const membership = await prisma.teamMember.findUnique({
      where: { teamId_userId: { teamId, userId } },
    });
    const team = membership ? await prisma.team.findUnique({ where: { id: teamId } }) : null;
    if (!team || team.archived) {
      throw new ApiError(404, TEAM_NOT_FOUND_MESSAGE);
    }
    const page = await findTeamVenuePage(prisma, {
      teamId,
      userId,
      includeArchived: query.includeArchived,
      sport: query.sport,
      comunaId: query.comunaId,
      cityNeedle: query.city !== null ? normalizeCity(query.city) : null,
      limit: query.limit,
      offset: query.offset,
    });
    const ids = page.rows.map((row) => row.id);
    const loaded =
      ids.length > 0
        ? await prisma.venue.findMany({ where: { id: { in: ids } }, include: WITH_COMUNA })
        : [];
    const byId = new Map(loaded.map((venue) => [venue.id, venue]));
    const venues: VenueForTeamSummaryView[] = [];
    for (const row of page.rows) {
      const venue = byId.get(row.id);
      if (venue) {
        // Una cancha no se borra nunca (soft-delete); el guard es solo defensivo.
        venues.push(toVenueForTeamSummary(venue, row.inTeamComunas));
      }
    }
    return { venues, total: page.total, limit: query.limit, offset: query.offset };
  }

  /** Detalle visible: no archivada para cualquiera; archivada solo para el owner. */
  async getDetail(userId: string, venueId: string): Promise<VenueDetailView> {
    const venue = await prisma.venue.findUnique({ where: { id: venueId }, include: WITH_COMUNA });
    if (!venue || (venue.archived && venue.ownerId !== userId)) {
      throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
    }
    const owner = await prisma.user.findUnique({ where: { id: venue.ownerId }, select: OWNER_SELECT });
    return toVenueDetail(venue, owner);
  }

  /** Metadatos públicos mínimos; no consulta ni expone información del dueño. */
  async getSharePreview(venueId: string): Promise<VenueSharePreview> {
    const venue = await prisma.venue.findUnique({ where: { id: venueId } });
    if (!venue || venue.archived) {
      throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
    }
    return {
      id: venue.id,
      name: venue.name,
      sports: venue.sports,
      address: venue.address,
      city: venue.city,
      photos: venue.photos,
    };
  }

  /**
   * SCRUM-24: ocupación de una cancha visible (mismo criterio que el detalle:
   * archivada solo para su dueño, si no 404 plano). Ventana
   * [inicio del día local `from`, inicio del día local `from + days`) en
   * America/Santiago, DST-safe. Solo partidos `confirmado` que se cruzan con
   * la ventana (sin recortarlos), filtrados y ordenados en SQL con el índice
   * (venueId, startAt). Dos consultas: cancha y bloques.
   */
  async getOccupancy(userId: string, venueId: string, query: OccupancyQuery): Promise<VenueOccupancyView> {
    const venue = await prisma.venue.findUnique({
      where: { id: venueId },
      select: { id: true, ownerId: true, archived: true },
    });
    if (!venue || (venue.archived && venue.ownerId !== userId)) {
      throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
    }
    const windowStart = startOfSantiagoDay(query.from);
    const windowEnd = startOfSantiagoDay(addCalendarDays(query.from, query.days));
    const rows = await prisma.match.findMany({
      where: {
        venueId,
        status: 'confirmado',
        startAt: { lt: windowEnd },
        endAt: { gt: windowStart },
      },
      orderBy: [{ startAt: 'asc' }, { id: 'asc' }],
      select: { startAt: true, endAt: true },
      take: OCCUPANCY_MAX_BLOCKS,
    });
    return toVenueOccupancy(venueId, formatCalendarDate(query.from), query.days, rows);
  }

  /**
   * Edición parcial (solo owner). Cancha archivada → 409.
   * SCRUM-222: `price` (objeto o null) se traduce a sus 3 columnas y viaja en el
   * MISMO `updateMany` condicional (dueño y no archivada) que el resto de los campos.
   */
  async update(userId: string, venueId: string, patch: UpdateVenueInput): Promise<VenueDetailView> {
    assertPriceNoteNotOffensive(patch.price);
    const { price, ...fields } = patch;
    const data = price === undefined ? fields : { ...fields, ...priceColumns(price) };
    let venue = await this.findOwned(userId, venueId);
    if (venue.archived) {
      throw new ApiError(409, VENUE_ARCHIVED_MESSAGE);
    }
    if (patch.comunaId !== undefined) {
      await assertComunaExists(patch.comunaId, VENUE_INVALID_MESSAGE);
    }
    // SCRUM-102: si el body toca lat/lng, el par RESULTANTE (body + estado
    // actual) debe ser ambos números o ambos null (misma regla que el POST).
    const touchesCoords = patch.lat !== undefined || patch.lng !== undefined;
    for (let attempt = 1; ; attempt += 1) {
      if (touchesCoords) {
        assertResultingLatLngPair(patch, venue);
      }
      // SCRUM-33 (3): escritura condicional. Si un DELETE concurrente archivó la
      // cancha entre la lectura y esta escritura, no se edita una cancha
      // archivada: count 0 → el mismo 409 que si ya estuviera archivada al leer.
      // SCRUM-102: con lat/lng en el body, además condiciona sobre el par leído
      // (sin TOCTOU: un PATCH concurrente no puede dejar un par mixto).
      const { count } = await prisma.venue.updateMany({
        where: touchesCoords
          ? { id: venueId, ownerId: userId, archived: false, lat: venue.lat, lng: venue.lng }
          : { id: venueId, ownerId: userId, archived: false },
        data,
      });
      if (count === 1) {
        break;
      }
      if (!touchesCoords) {
        throw new ApiError(409, VENUE_ARCHIVED_MESSAGE);
      }
      // Se relee: archivada → 409; si cambió el par, se reevalúa UNA vez.
      venue = await this.findOwned(userId, venueId);
      if (venue.archived) {
        throw new ApiError(409, VENUE_ARCHIVED_MESSAGE);
      }
      if (attempt >= 2) {
        throw new ApiError(409, VENUE_CHANGED_MESSAGE);
      }
    }
    const updated = await prisma.venue.findUnique({ where: { id: venueId }, include: WITH_COMUNA });
    if (!updated) {
      throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
    }
    const owner = await prisma.user.findUnique({ where: { id: updated.ownerId }, select: OWNER_SELECT });
    return toVenueDetail(updated, owner);
  }

  /**
   * SOFT-DELETE idempotente: marca archived=true si no lo estaba (la fila y
   * las fotos se conservan — prohibido hard-delete). Repetir → mismo 204.
   * SCRUM-108 (AC-5): la escritura también condiciona por dueño en la base
   * (`updateMany` con `ownerId`), igual que el PATCH; count 0 (otra request ya
   * la archivó) sigue siendo 204.
   */
  async archive(userId: string, venueId: string): Promise<void> {
    const venue = await this.findOwned(userId, venueId);
    if (!venue.archived) {
      await prisma.venue.updateMany({ where: { id: venueId, ownerId: userId }, data: { archived: true } });
    }
  }

  /**
   * 404 si no existe · no-owner → 403 (o 404 si la cancha está archivada,
   * para no leakear su existencia a ajenos).
   */
  private async findOwned(userId: string, venueId: string): Promise<VenueRow> {
    const venue = await prisma.venue.findUnique({ where: { id: venueId } });
    if (!venue) {
      throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
    }
    if (venue.ownerId !== userId) {
      if (venue.archived) {
        throw new ApiError(404, VENUE_NOT_FOUND_MESSAGE);
      }
      throw new ApiError(403, NOT_OWNER_MESSAGE);
    }
    return venue;
  }
}

/**
 * SCRUM-102: par lat/lng resultante = (lat del body si viene, si no el actual;
 * ídem lng). Mixto (uno null y el otro número) → 400 `latLng`, mismo campo y
 * mensaje que el POST. Un par legado mixto solo se rechaza si el body toca lat/lng.
 */
function assertResultingLatLngPair(
  patch: UpdateVenueInput,
  current: { lat: number | null; lng: number | null },
): void {
  const lat = patch.lat !== undefined ? patch.lat : current.lat;
  const lng = patch.lng !== undefined ? patch.lng : current.lng;
  if ((lat === null) !== (lng === null)) {
    throw new ApiError(400, VENUE_INVALID_MESSAGE, [{ field: 'latLng', message: LAT_LNG_TOGETHER_ERROR }]);
  }
}
