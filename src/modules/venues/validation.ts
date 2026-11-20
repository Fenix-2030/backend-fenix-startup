import { rejectUnknownQuery } from '../../utils/queryParams';
import type { FieldError } from '../../utils/httpError';
import { asRecord, isHttpUrl, MAX_DATE_HORIZON_DAYS, type ValidationResult } from '../../utils/validation';
import { SPORTS, type Sport } from '../teams/validation';
import { COMUNA_ID_PATTERN, comunaInvalidMessage } from '../comunas/validation';
import { UNKNOWN_FIELD_ERROR, validateText } from '../posts/validation';
import {
  addCalendarDays,
  compareDates,
  parseCalendarDate,
  santiagoCalendarDateOf,
  type CalendarDate,
} from '../../utils/santiagoDate';
import { clock } from '../../utils/clock';
import { FOOTBALL_FORMAT_ERROR, FOOTBALL_FORMATS, isFootballFormat, type FootballFormat } from '../../utils/footballFormats';

/**
 * Validación de inputs del módulo de canchas (SCRUM-16). Los tokens de
 * deporte son EXACTAMENTE los del wire-contract congelado (el mismo enum
 * de SCRUM-15, importado para que no haya dos fuentes de verdad):
 *   SportToken: 'futbol' | 'basquetbol' | 'otro'
 *   sports: SportToken[] (1..3, sin repetidos)
 * SCRUM-47: `comunaId` (slug del catálogo de comunas) es obligatorio en el
 * POST y editable (pero no anulable) en el PATCH. Acá se valida solo la FORMA;
 * que exista en el catálogo lo verifica el servicio (resolveComunas).
 * SCRUM-222 (contrato de gestión deportiva §2): `price` opcional en POST y PATCH:
 *   null (sin precio / quitar) u objeto { perHour, format?, note? }
 *   perHour: entero CLP 1..1.000.000 · format: 'f5' | 'f7' | 'f11' | null
 *   note: 1..80 caracteres tras trim, con la MISMA validación de texto del muro
 *   (posts/validation.validateText). El objeto reemplaza el precio completo y es
 *   estricto: una clave desconocida dentro de `price` → 400. El filtro de
 *   contenido ofensivo (422) lo aplica el servicio.
 */
/** SCRUM-222: formato de fútbol (token compartido del contrato; jugadores por lado). */
export type PriceFormat = FootballFormat;
export const PRICE_FORMATS: readonly PriceFormat[] = FOOTBALL_FORMATS;

export interface VenuePriceInput {
  perHour: number;
  format: PriceFormat | null;
  note: string | null;
}

export interface CreateVenueInput {
  name: string;
  sports: Sport[];
  address: string;
  city: string;
  lat: number | null;
  lng: number | null;
  photos: string[];
  comunaId: string;
  /** SCRUM-222: null = sin precio (ausente o `null` en el body). */
  price: VenuePriceInput | null;
}

export interface UpdateVenueInput {
  name?: string;
  sports?: Sport[];
  address?: string;
  city?: string;
  lat?: number | null;
  lng?: number | null;
  photos?: string[];
  comunaId?: string;
  /** SCRUM-222: objeto = reemplaza el precio completo; null = lo quita; ausente = no lo toca. */
  price?: VenuePriceInput | null;
}

/** SCRUM-24: query de GET /venues/:venueId/occupancy. `from` = fecha calendario en Chile. */
export interface OccupancyQuery {
  from: CalendarDate;
  days: number;
}

export interface ListVenuesQuery {
  city: string | null;
  sport: Sport | null;
  /** SCRUM-47: filtra por comuna (forma validada; existencia en el servicio). */
  comunaId: string | null;
  /** SCRUM-47: ordena primero las canchas de las comunas de este equipo. */
  forTeamId: string | null;
  includeArchived: boolean;
  limit: number;
  offset: number;
}

const NAME_MAX_LENGTH = 80;
const ADDRESS_MIN_LENGTH = 5;
const ADDRESS_MAX_LENGTH = 200;
const CITY_MAX_LENGTH = 100;
const PHOTOS_MAX_COUNT = 5;
const PHOTO_URL_MAX_LENGTH = 2048;
export const PRICE_PER_HOUR_MIN = 1;
export const PRICE_PER_HOUR_MAX = 1_000_000;
export const PRICE_NOTE_MAX_LENGTH = 80;
const PRICE_KEYS = ['perHour', 'format', 'note'] as const;
const OCCUPANCY_DAYS_DEFAULT = 7;
const OCCUPANCY_DAYS_MAX = 14;
const LIMIT_DEFAULT = 20;
const LIMIT_MAX = 50;

export const NAME_ERROR = 'El nombre debe tener entre 1 y 80 caracteres';
export const SPORTS_ERROR =
  'sports debe ser un array de 1 a 3 deportes ("futbol", "basquetbol" u "otro") sin repetidos';
export const ADDRESS_ERROR = 'La dirección debe tener entre 5 y 200 caracteres';
export const CITY_ERROR = 'La ciudad debe tener entre 1 y 100 caracteres';
export const LAT_ERROR = 'lat debe ser un número entre -90 y 90';
export const LNG_ERROR = 'lng debe ser un número entre -180 y 180';
export const LAT_LNG_TOGETHER_ERROR = 'lat y lng deben enviarse juntos o ninguno';
export const PHOTOS_ERROR =
  'photos debe ser un array de hasta 5 URLs http(s) de hasta 2048 caracteres';
export const EMPTY_UPDATE_ERROR = 'Debes enviar al menos un campo para actualizar';
export const PRICE_ERROR = 'price debe ser null o un objeto { perHour, format, note }';
export const PRICE_PER_HOUR_ERROR = 'El precio por hora debe ser un número entero entre 1 y 1.000.000';
export const PRICE_FORMAT_ERROR = FOOTBALL_FORMAT_ERROR;
export const PRICE_NOTE_ERROR = `El detalle debe tener entre 1 y ${PRICE_NOTE_MAX_LENGTH} caracteres`;
export const SPORT_QUERY_ERROR = 'El deporte debe ser "futbol", "basquetbol" u "otro"';
export const LIMIT_QUERY_ERROR = 'limit debe ser un entero entre 1 y 50';
export const OFFSET_QUERY_ERROR = 'offset debe ser un entero mayor o igual a 0';
export const CITY_QUERY_ERROR = 'city debe ser un texto';
export const CITY_QUERY_LENGTH_ERROR = `city admite hasta ${CITY_MAX_LENGTH} caracteres`;
export const COMUNA_ID_FIELD = 'comunaId';
export const COMUNA_REQUIRED_ERROR = 'Elige la comuna de la cancha';
export const FOR_TEAM_ID_QUERY_ERROR = 'forTeamId debe ser un id de equipo válido';
export const OCCUPANCY_FROM_ERROR = 'from debe ser una fecha válida con formato AAAA-MM-DD';
/** SCRUM-93: `from` fuera de [hoy − 365, hoy + 365] en America/Santiago. */
export const OCCUPANCY_FROM_RANGE_ERROR = 'from debe estar dentro de 1 año desde hoy';
export const OCCUPANCY_DAYS_ERROR = `days debe ser un entero entre 1 y ${OCCUPANCY_DAYS_MAX}`;

/** Mensajes de envelope (los usan rutas y servicio). */
export const VENUE_INVALID_MESSAGE = 'Datos de cancha inválidos';
export const QUERY_INVALID_MESSAGE = 'Parámetros de búsqueda inválidos';

/** Forma de un id de equipo (cuid de Prisma; mismo patrón que teams/routes). */
const TEAM_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function validateTrimmedString(
  raw: unknown,
  field: string,
  minLength: number,
  maxLength: number,
  message: string,
): { errors: FieldError[]; value: string | null } {
  if (typeof raw !== 'string') {
    return { errors: [{ field, message }], value: null };
  }
  const trimmed = raw.trim();
  if (trimmed.length < minLength || trimmed.length > maxLength) {
    return { errors: [{ field, message }], value: null };
  }
  return { errors: [], value: trimmed };
}

function validateName(raw: unknown): { errors: FieldError[]; value: string | null } {
  return validateTrimmedString(raw, 'name', 1, NAME_MAX_LENGTH, NAME_ERROR);
}

function validateAddress(raw: unknown): { errors: FieldError[]; value: string | null } {
  return validateTrimmedString(raw, 'address', ADDRESS_MIN_LENGTH, ADDRESS_MAX_LENGTH, ADDRESS_ERROR);
}

function validateCity(raw: unknown): { errors: FieldError[]; value: string | null } {
  return validateTrimmedString(raw, 'city', 1, CITY_MAX_LENGTH, CITY_ERROR);
}

/** sports: array de 1..3 tokens wire, sin repetidos; conserva el orden enviado. */
function validateSports(raw: unknown): { errors: FieldError[]; value: Sport[] | null } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 3) {
    return { errors: [{ field: 'sports', message: SPORTS_ERROR }], value: null };
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || !SPORTS.includes(item as Sport) || seen.has(item)) {
      return { errors: [{ field: 'sports', message: SPORTS_ERROR }], value: null };
    }
    seen.add(item);
  }
  return { errors: [], value: [...raw] as Sport[] };
}

/**
 * lat/lng opcionales: `undefined`/`null` → null (sin coordenadas / limpiar).
 * Si viene un número debe estar en rango; cualquier otra cosa → inválido
 * (value `undefined` distingue "inválido" de null = "sin valor").
 */
function validateLat(raw: unknown): { errors: FieldError[]; value: number | null | undefined } {
  if (raw === undefined || raw === null) {
    return { errors: [], value: null };
  }
  if (typeof raw !== 'number' || Number.isNaN(raw) || raw < -90 || raw > 90) {
    return { errors: [{ field: 'lat', message: LAT_ERROR }], value: undefined };
  }
  return { errors: [], value: raw };
}

function validateLng(raw: unknown): { errors: FieldError[]; value: number | null | undefined } {
  if (raw === undefined || raw === null) {
    return { errors: [], value: null };
  }
  if (typeof raw !== 'number' || Number.isNaN(raw) || raw < -180 || raw > 180) {
    return { errors: [{ field: 'lng', message: LNG_ERROR }], value: undefined };
  }
  return { errors: [], value: raw };
}

/**
 * comunaId (SCRUM-47) en body: ausente, `null` o '' → "Elige la comuna de la
 * cancha" (en el PATCH `null` tampoco se permite: la comuna no se puede
 * quitar); no-string o sin forma de slug → "Comuna inválida" (el id se
 * refleja solo si cumple `^[a-z0-9-]{1,64}$`, ver comunaInvalidMessage).
 */
function validateComunaId(raw: unknown): { errors: FieldError[]; value: string | null } {
  if (raw === undefined || raw === null || raw === '') {
    return { errors: [{ field: COMUNA_ID_FIELD, message: COMUNA_REQUIRED_ERROR }], value: null };
  }
  if (typeof raw !== 'string' || !COMUNA_ID_PATTERN.test(raw)) {
    return { errors: [{ field: COMUNA_ID_FIELD, message: comunaInvalidMessage(raw) }], value: null };
  }
  return { errors: [], value: raw };
}

/** photos opcional: ausente → []. Si viene: array de 0..5 URLs http(s) de hasta 2048. */
function validatePhotos(raw: unknown): { errors: FieldError[]; value: string[] | null } {
  if (raw === undefined) {
    return { errors: [], value: [] };
  }
  if (!Array.isArray(raw) || raw.length > PHOTOS_MAX_COUNT) {
    return { errors: [{ field: 'photos', message: PHOTOS_ERROR }], value: null };
  }
  for (const item of raw) {
    if (
      typeof item !== 'string' ||
      item.length === 0 ||
      item.length > PHOTO_URL_MAX_LENGTH ||
      !isHttpUrl(item)
    ) {
      return { errors: [{ field: 'photos', message: PHOTOS_ERROR }], value: null };
    }
  }
  return { errors: [], value: [...raw] };
}

/**
 * SCRUM-222: `price`. `undefined`/`null` → null (sin precio / quitar). Si viene
 * debe ser un objeto plano con SOLO `perHour`, `format` y `note`; se informan
 * todos los campos inválidos (`price.<campo>`). Devuelve value `undefined`
 * cuando es INVÁLIDO (para distinguirlo de null = "sin precio").
 * - perHour: number entero (no string) entre 1 y 1.000.000.
 * - format: ausente o null → null; si viene, EXACTAMENTE uno de los tokens.
 * - note: ausente o null → null; si viene, la validación de texto del muro
 *   (trim, 1..80 en code points, sin controles ni bidi, con algo visible).
 */
function validatePrice(raw: unknown): { errors: FieldError[]; value: VenuePriceInput | null | undefined } {
  if (raw === undefined || raw === null) {
    return { errors: [], value: null };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { errors: [{ field: 'price', message: PRICE_ERROR }], value: undefined };
  }
  const record = raw as Record<string, unknown>;
  const errors: FieldError[] = Object.keys(record)
    .filter((key) => !(PRICE_KEYS as readonly string[]).includes(key))
    .slice(0, 10)
    .map((key) => ({ field: `price.${key.slice(0, 64)}`, message: UNKNOWN_FIELD_ERROR }));

  const perHour = record.perHour;
  const perHourValid =
    typeof perHour === 'number' &&
    Number.isInteger(perHour) &&
    perHour >= PRICE_PER_HOUR_MIN &&
    perHour <= PRICE_PER_HOUR_MAX;
  if (!perHourValid) {
    errors.push({ field: 'price.perHour', message: PRICE_PER_HOUR_ERROR });
  }

  let format: PriceFormat | null = null;
  if (record.format !== undefined && record.format !== null) {
    if (isFootballFormat(record.format)) {
      format = record.format;
    } else {
      errors.push({ field: 'price.format', message: PRICE_FORMAT_ERROR });
    }
  }

  let note: string | null = null;
  if (record.note !== undefined && record.note !== null) {
    const text = validateText(record.note, PRICE_NOTE_MAX_LENGTH, PRICE_NOTE_ERROR);
    if (text.value === null) {
      errors.push({ field: 'price.note', message: PRICE_NOTE_ERROR });
    } else {
      note = text.value;
    }
  }

  if (errors.length > 0) {
    return { errors, value: undefined };
  }
  return { errors: [], value: { perHour: perHour as number, format, note } };
}

export function validateCreateVenue(body: unknown): ValidationResult<CreateVenueInput> {
  const record = asRecord(body);
  const name = validateName(record.name);
  const sports = validateSports(record.sports);
  const address = validateAddress(record.address);
  const city = validateCity(record.city);
  const lat = validateLat(record.lat);
  const lng = validateLng(record.lng);
  const photos = validatePhotos(record.photos);
  const comunaId = validateComunaId(record.comunaId);
  const price = validatePrice(record.price);
  const errors = [
    ...name.errors,
    ...sports.errors,
    ...address.errors,
    ...city.errors,
    ...lat.errors,
    ...lng.errors,
    ...photos.errors,
    ...comunaId.errors,
    ...price.errors,
  ];
  const nameValue = name.value;
  const sportsValue = sports.value;
  const addressValue = address.value;
  const cityValue = city.value;
  const latValue = lat.value;
  const lngValue = lng.value;
  const photosValue = photos.value;
  const comunaIdValue = comunaId.value;
  const priceValue = price.value;
  if (
    nameValue === null ||
    sportsValue === null ||
    addressValue === null ||
    cityValue === null ||
    latValue === undefined ||
    lngValue === undefined ||
    photosValue === null ||
    comunaIdValue === null ||
    priceValue === undefined
  ) {
    return { errors, value: null };
  }
  // Regla de creación: lat y lng van juntos o ninguno.
  if ((latValue === null) !== (lngValue === null)) {
    return { errors: [{ field: 'latLng', message: LAT_LNG_TOGETHER_ERROR }], value: null };
  }
  return {
    errors: [],
    value: {
      name: nameValue,
      sports: sportsValue,
      address: addressValue,
      city: cityValue,
      lat: latValue,
      lng: lngValue,
      photos: photosValue,
      comunaId: comunaIdValue,
      price: priceValue,
    },
  };
}

export function validateUpdateVenue(body: unknown): ValidationResult<UpdateVenueInput> {
  const record = asRecord(body);
  const hasName = 'name' in record;
  const hasSports = 'sports' in record;
  const hasAddress = 'address' in record;
  const hasCity = 'city' in record;
  const hasLat = 'lat' in record;
  const hasLng = 'lng' in record;
  const hasPhotos = 'photos' in record;
  const hasComunaId = 'comunaId' in record;
  const hasPrice = 'price' in record;
  if (
    !hasName &&
    !hasSports &&
    !hasAddress &&
    !hasCity &&
    !hasLat &&
    !hasLng &&
    !hasPhotos &&
    !hasComunaId &&
    !hasPrice
  ) {
    return { errors: [{ field: 'body', message: EMPTY_UPDATE_ERROR }], value: null };
  }
  const name = hasName ? validateName(record.name) : { errors: [], value: null };
  const sports = hasSports ? validateSports(record.sports) : { errors: [], value: null };
  const address = hasAddress ? validateAddress(record.address) : { errors: [], value: null };
  const city = hasCity ? validateCity(record.city) : { errors: [], value: null };
  const lat = hasLat ? validateLat(record.lat) : { errors: [], value: null };
  const lng = hasLng ? validateLng(record.lng) : { errors: [], value: null };
  const photos = hasPhotos ? validatePhotos(record.photos) : { errors: [], value: null };
  const comunaId = hasComunaId ? validateComunaId(record.comunaId) : { errors: [], value: null };
  const price = hasPrice ? validatePrice(record.price) : { errors: [], value: null };
  const errors = [
    ...name.errors,
    ...sports.errors,
    ...address.errors,
    ...city.errors,
    ...lat.errors,
    ...lng.errors,
    ...photos.errors,
    ...comunaId.errors,
    ...price.errors,
  ];
  const anyInvalid =
    (hasName && name.value === null) ||
    (hasSports && sports.value === null) ||
    (hasAddress && address.value === null) ||
    (hasCity && city.value === null) ||
    (hasLat && lat.value === undefined) ||
    (hasLng && lng.value === undefined) ||
    (hasPhotos && photos.value === null) ||
    (hasComunaId && comunaId.value === null) ||
    (hasPrice && price.value === undefined);
  if (anyInvalid) {
    return { errors, value: null };
  }
  const value: UpdateVenueInput = {};
  if (hasName) value.name = name.value ?? undefined;
  if (hasSports) value.sports = sports.value ?? undefined;
  if (hasAddress) value.address = address.value ?? undefined;
  if (hasCity) value.city = city.value ?? undefined;
  if (hasLat) value.lat = lat.value; // number | null: null limpia el campo
  if (hasLng) value.lng = lng.value;
  if (hasPhotos) value.photos = photos.value ?? undefined;
  if (hasComunaId) value.comunaId = comunaId.value ?? undefined;
  if (hasPrice) value.price = price.value ?? null; // objeto = reemplaza; null = quita el precio
  return { errors: [], value };
}

function parseInteger(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) {
    return null;
  }
  return parsed;
}

/** SCRUM-92: params aceptados por GET /venues; cualquier otro → 400. */
export const LIST_VENUES_QUERY_PARAMS = [
  'city',
  'sport',
  'comunaId',
  'forTeamId',
  'includeArchived',
  'limit',
  'offset',
] as const;

export function validateListVenuesQuery(query: Record<string, unknown>): ValidationResult<ListVenuesQuery> {
  // SCRUM-92: primero la forma (params desconocidos, repetidos o anidados);
  // si falla, se responde solo con esos errores, sin validar valores.
  const shapeErrors = rejectUnknownQuery(query, LIST_VENUES_QUERY_PARAMS);
  if (shapeErrors.length > 0) {
    return { errors: shapeErrors, value: null };
  }

  const errors: FieldError[] = [];

  const cityRaw = query.city;
  let city: string | null = null;
  if (cityRaw !== undefined) {
    // SCRUM-92: rejectUnknownQuery ya rechazó city no-texto (repetido/anidado);
    // esta rama queda como defensa y para el narrowing de TS.
    /* istanbul ignore if */
    if (typeof cityRaw !== 'string') {
      errors.push({ field: 'city', message: CITY_QUERY_ERROR });
    } else {
      const trimmed = cityRaw.trim();
      if (trimmed.length > CITY_MAX_LENGTH) {
        // SCRUM-33 (7): mismo tope que el campo city de la cancha; un filtro más
        // largo no puede coincidir con nada y solo cuesta CPU (filtro en app).
        errors.push({ field: 'city', message: CITY_QUERY_LENGTH_ERROR });
      } else {
        city = trimmed.length > 0 ? trimmed : null; // vacío = sin filtro (leniente)
      }
    }
  }

  const sportRaw = query.sport;
  let sport: Sport | null = null;
  if (sportRaw !== undefined) {
    if (typeof sportRaw !== 'string' || !SPORTS.includes(sportRaw as Sport)) {
      errors.push({ field: 'sport', message: SPORT_QUERY_ERROR });
    } else {
      sport = sportRaw as Sport;
    }
  }

  // SCRUM-47: comunaId estricto (como sport): string con forma de slug; que
  // exista en el catálogo lo verifica el servicio.
  const comunaIdRaw = query.comunaId;
  let comunaId: string | null = null;
  if (comunaIdRaw !== undefined) {
    if (typeof comunaIdRaw !== 'string' || !COMUNA_ID_PATTERN.test(comunaIdRaw)) {
      errors.push({ field: COMUNA_ID_FIELD, message: comunaInvalidMessage(comunaIdRaw) });
    } else {
      comunaId = comunaIdRaw;
    }
  }

  const forTeamIdRaw = query.forTeamId;
  let forTeamId: string | null = null;
  if (forTeamIdRaw !== undefined) {
    if (typeof forTeamIdRaw !== 'string' || !TEAM_ID_PATTERN.test(forTeamIdRaw)) {
      errors.push({ field: 'forTeamId', message: FOR_TEAM_ID_QUERY_ERROR });
    } else {
      forTeamId = forTeamIdRaw;
    }
  }

  // includeArchived leniente (mismo patrón que teams): solo 'true' activa.
  const includeArchived = query.includeArchived === 'true';

  let limit = LIMIT_DEFAULT;
  if (query.limit !== undefined) {
    const parsed = parseInteger(query.limit);
    if (parsed === null || parsed < 1 || parsed > LIMIT_MAX) {
      errors.push({ field: 'limit', message: LIMIT_QUERY_ERROR });
    } else {
      limit = parsed;
    }
  }

  let offset = 0;
  if (query.offset !== undefined) {
    const parsed = parseInteger(query.offset);
    if (parsed === null) {
      errors.push({ field: 'offset', message: OFFSET_QUERY_ERROR });
    } else {
      offset = parsed;
    }
  }

  if (errors.length > 0) {
    return { errors, value: null };
  }
  return { errors: [], value: { city, sport, comunaId, forTeamId, includeArchived, limit, offset } };
}

/**
 * SCRUM-24: query de GET /venues/:venueId/occupancy.
 *   from: `AAAA-MM-DD` con fecha real (sin rollover); por defecto, hoy en
 *         America/Santiago (no en UTC).
 *   days: entero decimal sin signo 1..14; por defecto 7.
 * Un param repetido llega como array → 400. `now` es inyectable para tests.
 * SCRUM-93: `from` dentro de [hoy − 365, hoy + 365] (hoy en Chile, inclusivo);
 * evita el 500 por años extremos (0001, 9999) al calcular la ventana.
 */
export const OCCUPANCY_QUERY_PARAMS: readonly string[] = ['from', 'days'];

export function validateOccupancyQuery(query: unknown, now: Date = clock.now()): ValidationResult<OccupancyQuery> {
  const record = asRecord(query);
  // SCRUM-92: primero la forma (params desconocidos, repetidos o anidados);
  // si falla, se responde solo con esos errores, sin validar valores.
  const shapeErrors = rejectUnknownQuery(record, OCCUPANCY_QUERY_PARAMS);
  if (shapeErrors.length > 0) {
    return { errors: shapeErrors, value: null };
  }
  const errors: FieldError[] = [];

  const today = santiagoCalendarDateOf(now);
  let from: CalendarDate | null = today;
  if (record.from !== undefined) {
    // SCRUM-92: rejectUnknownQuery ya rechazó from no-texto (repetido/anidado);
    // el ternario queda como defensa y para el narrowing de TS.
    /* istanbul ignore next */
    from = typeof record.from === 'string' ? parseCalendarDate(record.from) : null;
    if (from === null) {
      errors.push({ field: 'from', message: OCCUPANCY_FROM_ERROR });
    } else if (
      compareDates(from, addCalendarDays(today, -MAX_DATE_HORIZON_DAYS)) < 0 ||
      compareDates(from, addCalendarDays(today, MAX_DATE_HORIZON_DAYS)) > 0
    ) {
      errors.push({ field: 'from', message: OCCUPANCY_FROM_RANGE_ERROR });
      from = null;
    }
  }

  let days: number | null = OCCUPANCY_DAYS_DEFAULT;
  if (record.days !== undefined) {
    const parsed = parseInteger(record.days);
    days = parsed !== null && parsed >= 1 && parsed <= OCCUPANCY_DAYS_MAX ? parsed : null;
    if (days === null) {
      errors.push({ field: 'days', message: OCCUPANCY_DAYS_ERROR });
    }
  }

  if (errors.length > 0 || from === null || days === null) {
    return { errors, value: null };
  }
  return { errors: [], value: { from, days } };
}
