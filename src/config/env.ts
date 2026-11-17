/**
 * Lectura y validación de variables de entorno.
 * Sin valores por defecto secretos: DATABASE_URL y JWT_SECRET son obligatorios.
 * Fail-fast al arrancar si falta algo: el proceso no levanta con config inválida.
 */
export interface Env {
  PORT: number;
  DATABASE_URL: string;
  JWT_SECRET: string;
  NODE_ENV: string;
  /** Origenes permitidos para CORS (con credentials). Default dev: localhost:5173. */
  CORS_ORIGINS: string[];
  /**
   * La cookie refresh usa Secure + SameSite=None cuando es true (prod con
   * frontend en otro dominio). Default: derivado de NODE_ENV=production.
   */
  COOKIE_SECURE: boolean;
  /**
   * Saltos de proxy confiables para `app.set('trust proxy', n)` (SCRUM-26).
   * Detrás del router de Heroku es 1: req.ip pasa a ser la IP real del cliente
   * (la que Heroku agrega a X-Forwarded-For) y el rate limit deja de ser un
   * bucket global con la IP del proxy. 0 = no confiar en ningún proxy.
   * Default: 1 si NODE_ENV=production, si no 0.
   */
  TRUST_PROXY: number;
  /** SCRUM-14: client ID OAuth web de Google. null = login con Google desactivado. */
  GOOGLE_CLIENT_ID: string | null;
  /**
   * SCRUM-193: origen de la app web (scheme://host[:puerto], sin path) con el
   * que se arman los enlaces de invitación (`<origen>/i/<token>`). Opcional:
   * null = se usa el primer origen de CORS_ORIGINS. Conviene definirla si
   * CORS_ORIGINS lista más de un origen (preview, staging, segundo frontend).
   */
  APP_BASE_URL: string | null;
}

const DEFAULT_PORT = 3000;
const DEFAULT_CORS_ORIGIN = 'http://localhost:5173';
const CORS_ORIGIN_PATTERN = /^https?:\/\/\S+$/;

/** Origin canónico (como lo envía el navegador) o error si trae path/query/hash. */
function normalizeOrigin(value: string, variable: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${variable} inválida: "${value}" debe ser una URL http(s) absoluta`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${variable} inválida: "${value}" debe ser una URL http(s) absoluta`);
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '' || url.password !== '') {
    throw new Error(`${variable} inválida: "${value}" debe ser solo scheme://host[:puerto], sin path`);
  }
  return url.origin;
}

function normalizeCorsOrigin(value: string): string {
  return normalizeOrigin(value, 'CORS_ORIGINS');
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  let port = DEFAULT_PORT;
  const portRaw = source.PORT?.trim();
  if (portRaw) {
    port = Number(portRaw);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error(`PORT inválido: "${portRaw}" (debe ser un entero entre 1 y 65535)`);
    }
  }

  const databaseUrl = source.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL es obligatoria (ej: postgresql://user:pass@host:5432/fenix_dev)',
    );
  }
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
    throw new Error(
      'DATABASE_URL inválida: debe tener formato postgresql://usuario:clave@host:puerto/bd',
    );
  }

  const jwtSecret = source.JWT_SECRET?.trim();
  if (!jwtSecret) {
    throw new Error('JWT_SECRET es obligatorio (genera un valor largo y aleatorio)');
  }
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET debe tener al menos 32 caracteres (genera uno largo y aleatorio)');
  }

  const nodeEnv = source.NODE_ENV?.trim() || 'development';

  const corsOriginsRaw = source.CORS_ORIGINS?.trim();
  // SCRUM-52: en producción el default de desarrollo dejaría al frontend real
  // bloqueado por CORS/CSRF con una release que "parece" sana. Mejor fallar: el
  // Procfile corre loadEnv() en la fase release, así que Heroku no activa la versión.
  if (nodeEnv === 'production' && !corsOriginsRaw) {
    throw new Error(
      'CORS_ORIGINS es obligatoria en producción (ej: https://fenix-frontend.herokuapp.com)',
    );
  }
  const corsOrigins = corsOriginsRaw
    ? corsOriginsRaw
        .split(',')
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0)
    : [DEFAULT_CORS_ORIGIN];
  // SCRUM-193 (review): `CORS_ORIGINS=","` no es vacía pero no deja ningún origen tras el
  // split. En producción es el mismo error de configuración que no definirla (SCRUM-52):
  // CORS bloquearía al frontend y los enlaces de invitación caerían al origen de desarrollo.
  if (nodeEnv === 'production' && corsOrigins.length === 0) {
    throw new Error(
      'CORS_ORIGINS es obligatoria en producción y no contiene ningún origen (ej: https://fenix-frontend.herokuapp.com)',
    );
  }
  for (const origin of corsOrigins) {
    if (!CORS_ORIGIN_PATTERN.test(origin)) {
      throw new Error(`CORS_ORIGINS inválida: "${origin}" debe ser una URL http(s) absoluta`);
    }
  }
  // Review SCRUM-25 (O2): CORS y el guard CSRF comparan el header Origin como
  // string exacto; se normaliza cada valor al origin canónico del navegador
  // (minúsculas, sin puerto por defecto, IDN en punycode, sin barra final).
  // Un valor con path, query o hash es un error de configuración.
  const normalizedCorsOrigins = corsOrigins.map(normalizeCorsOrigin);

  let cookieSecure = nodeEnv === 'production';
  const cookieSecureRaw = source.COOKIE_SECURE?.trim();
  if (cookieSecureRaw === 'true') {
    cookieSecure = true;
  } else if (cookieSecureRaw === 'false') {
    cookieSecure = false;
  } else if (cookieSecureRaw) {
    throw new Error('COOKIE_SECURE inválido: debe ser "true" o "false"');
  }

  let trustProxy = nodeEnv === 'production' ? 1 : 0;
  const trustProxyRaw = source.TRUST_PROXY?.trim();
  if (trustProxyRaw) {
    if (!/^\d{1,2}$/.test(trustProxyRaw) || Number(trustProxyRaw) > 10) {
      // Nunca "true": confiar en todos los saltos deja falsificar la IP con X-Forwarded-For.
      throw new Error('TRUST_PROXY inválido: debe ser un entero entre 0 y 10 (en Heroku, 1)');
    }
    trustProxy = Number(trustProxyRaw);
  }

  const googleClientIdRaw = source.GOOGLE_CLIENT_ID?.trim();
  if (googleClientIdRaw && !/^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/.test(googleClientIdRaw)) {
    throw new Error('GOOGLE_CLIENT_ID inválido: debe terminar en .apps.googleusercontent.com');
  }

  const appBaseUrlRaw = source.APP_BASE_URL?.trim();
  const appBaseUrl = appBaseUrlRaw ? normalizeOrigin(appBaseUrlRaw, 'APP_BASE_URL') : null;

  return {
    PORT: port,
    DATABASE_URL: databaseUrl,
    JWT_SECRET: jwtSecret,
    NODE_ENV: nodeEnv,
    CORS_ORIGINS: normalizedCorsOrigins,
    COOKIE_SECURE: cookieSecure,
    TRUST_PROXY: trustProxy,
    GOOGLE_CLIENT_ID: googleClientIdRaw || null,
    APP_BASE_URL: appBaseUrl,
  };
}
