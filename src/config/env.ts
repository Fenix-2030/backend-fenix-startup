/**
 * Lectura y validación de variables de entorno.
 * Sin valores por defecto secretos: DATABASE_URL y JWT_SECRET son obligatorios.
 * Fail-fast al arrancar si falta algo: el proceso no levanta con config inválida.
 */
export interface Env {
  PORT: number;
  DATABASE_URL: string;
  JWT_SECRET: string;
}

const DEFAULT_PORT = 3000;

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
    throw new Error('JWT_SECRET es obligatorio (generá un valor largo y aleatorio)');
  }
  if (jwtSecret.length < 32) {
    throw new Error('JWT_SECRET debe tener al menos 32 caracteres (generá uno largo y aleatorio)');
  }

  return { PORT: port, DATABASE_URL: databaseUrl, JWT_SECRET: jwtSecret };
}
