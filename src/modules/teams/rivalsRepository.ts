import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';

/**
 * Consulta SQL de rivales sugeridos (SCRUM-46). Aislada en este módulo para
 * que los tests unitarios la mockeen (el mock de Prisma es fail-closed con
 * `$queryRaw` desconocido); la SQL real se prueba en
 * tests/integration/rivals.int.test.ts contra PostgreSQL.
 *
 * Todo se resuelve en SQL (nunca se traen todos los equipos a memoria):
 * filtro, conteo de comunas en común, orden, LIMIT/OFFSET y `total` (con el
 * MISMO WHERE). Todo input va parametrizado con `Prisma.sql`.
 *
 * Búsqueda sin distinguir mayúsculas ni tildes SIN extensiones (no se usa
 * `unaccent`): `translate()` reemplaza vocales con tilde/diéresis y la ñ
 * (mayúsculas y minúsculas) por su letra base, tanto en el nombre como en el
 * patrón, y luego `ILIKE` ignora mayúsculas (las letras ya son ASCII, así que
 * no depende del locale de la base). Los comodines `%`, `_` y el escape `\`
 * del usuario se escapan antes (ver `escapeLikePattern`).
 */

/**
 * Letras con tilde/diéresis/virgulilla, ñ y ç → letra base (misma longitud,
 * posición a posición). Review SCRUM-46: se suman ã/õ/ç (nombres como "Conceição").
 */
export const ACCENTED_CHARS = 'áéíóúàèìòùäëïöüâêîôûñãõçÁÉÍÓÚÀÈÌÒÙÄËÏÖÜÂÊÎÔÛÑÃÕÇ';
export const BASE_CHARS = 'aeiouaeiouaeiouaeiounaocAEIOUAEIOUAEIOUAEIOUNAOC';

export interface RivalsQueryParams {
  teamId: string;
  userId: string;
  sport: string;
  /** Texto de búsqueda ya validado (trim, 2..60) o null si no hay búsqueda. */
  search: string | null;
  limit: number;
  offset: number;
}

export interface RivalRow {
  id: string;
  name: string;
  sport: string;
  logoUrl: string | null;
  createdAt: Date;
  sharedComunas: number;
}

export interface RivalsPage {
  rows: RivalRow[];
  total: number;
  teamHasComunas: boolean;
}

/** Escapa `\`, `%` y `_` para que el input se trate como texto literal en LIKE/ILIKE (ESCAPE '\'). */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** WHERE común a la página y al `total`. */
function candidatesWhere(params: RivalsQueryParams): Prisma.Sql {
  const conditions: Prisma.Sql[] = [
    Prisma.sql`t."archived" = false`,
    Prisma.sql`t."sport" = ${params.sport}`,
    Prisma.sql`t."id" <> ${params.teamId}`,
    Prisma.sql`NOT EXISTS (SELECT 1 FROM "TeamMember" m WHERE m."teamId" = t."id" AND m."userId" = ${params.userId})`,
  ];
  if (params.search !== null) {
    const pattern = `%${escapeLikePattern(params.search)}%`;
    conditions.push(
      Prisma.sql`translate(t."name", ${ACCENTED_CHARS}, ${BASE_CHARS}) ILIKE translate(${pattern}, ${ACCENTED_CHARS}, ${BASE_CHARS}) ESCAPE '\\'`,
    );
  }
  return Prisma.join(conditions, ' AND ');
}

/** Construye las 3 consultas (exportado para verificar en unit tests que todo va parametrizado). */
export function buildRivalsQueries(params: RivalsQueryParams): {
  page: Prisma.Sql;
  total: Prisma.Sql;
  teamHasComunas: Prisma.Sql;
} {
  const where = candidatesWhere(params);
  const page = Prisma.sql`SELECT t."id", t."name", t."sport", t."logoUrl", t."createdAt",
  (SELECT COUNT(*)::int FROM "team_comunas" tc
    WHERE tc."teamId" = t."id"
      AND tc."comunaId" IN (SELECT mine."comunaId" FROM "team_comunas" mine WHERE mine."teamId" = ${params.teamId})
  ) AS "sharedComunas"
FROM "Team" t
WHERE ${where}
ORDER BY "sharedComunas" DESC, t."createdAt" DESC, t."id" COLLATE "C" ASC
LIMIT ${params.limit} OFFSET ${params.offset}`;
  const total = Prisma.sql`SELECT COUNT(*)::int AS "total" FROM "Team" t WHERE ${where}`;
  const teamHasComunas = Prisma.sql`SELECT EXISTS (SELECT 1 FROM "team_comunas" WHERE "teamId" = ${params.teamId}) AS "hasComunas"`;
  return { page, total, teamHasComunas };
}

/** Ejecuta la página de rivales, el `total` y si el equipo propio tiene comunas. */
export async function findRivals(params: RivalsQueryParams): Promise<RivalsPage> {
  const queries = buildRivalsQueries(params);
  const [rows, totals, has] = await Promise.all([
    prisma.$queryRaw<RivalRow[]>(queries.page),
    prisma.$queryRaw<{ total: number }[]>(queries.total),
    prisma.$queryRaw<{ hasComunas: boolean }[]>(queries.teamHasComunas),
  ]);
  return {
    rows: rows.map((row) => ({ ...row, sharedComunas: Number(row.sharedComunas) })),
    total: Number(totals[0]?.total ?? 0),
    teamHasComunas: has[0]?.hasComunas === true,
  };
}
