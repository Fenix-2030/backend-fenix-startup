import { Prisma } from '@prisma/client';

/**
 * SQL del listado de canchas con `forTeamId` (SCRUM-47). Aislado en este
 * módulo para poder mockearlo en los tests unitarios (el mock de Prisma no
 * emula SQL arbitrario); la SQL real se prueba en tests/integration.
 *
 * Filtro, orden y paginación se resuelven TODOS en Postgres (nada de traer
 * todo y ordenar en memoria):
 *   ORDER BY (CASE WHEN la comuna de la cancha está en team_comunas del equipo
 *             THEN 0 ELSE 1 END), "createdAt" DESC, "id" DESC
 * `createdAt DESC` es el orden actual del listado (desempate dentro de cada
 * grupo); `id DESC` solo lo vuelve determinístico ante createdAt iguales.
 * El LEFT JOIN a team_comunas no duplica filas: su PK es (teamId, comunaId).
 * Nombres físicos: "venues" (@@map), "team_comunas" (@@map), columnas camelCase.
 */
type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

export interface TeamVenuePageParams {
  teamId: string;
  userId: string;
  includeArchived: boolean;
  sport: string | null;
  comunaId: string | null;
  /** Aguja YA normalizada con normalizeCity (minúsculas, sin diacríticos). */
  cityNeedle: string | null;
  limit: number;
  offset: number;
}

export interface TeamVenuePageRow {
  id: string;
  inTeamComunas: boolean;
}

export interface TeamVenuePage {
  rows: TeamVenuePageRow[];
  total: number;
}

/** Rango Unicode de diacríticos combinantes: el mismo que strippea normalizeCity. */
const COMBINING_MARKS_CLASS = '[̀-ͯ]';

/** Escapa los comodines de LIKE (`\`, `%`, `_`) para buscar la aguja literal. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * WHERE compartido por la página y el total. Visibilidad igual a la del
 * listado normal: no archivadas o (con includeArchived) archivadas PROPIAS.
 * `city` replica normalizeCity en SQL: NFD → quita diacríticos → minúsculas,
 * y `contains` literal (LIKE con comodines escapados).
 */
export function teamVenueWhere(params: TeamVenuePageParams): Prisma.Sql {
  const conditions: Prisma.Sql[] = [
    params.includeArchived
      ? Prisma.sql`(v."archived" = false OR v."ownerId" = ${params.userId})`
      : Prisma.sql`v."archived" = false`,
  ];
  if (params.sport !== null) {
    conditions.push(Prisma.sql`${params.sport} = ANY(v."sports")`);
  }
  if (params.comunaId !== null) {
    conditions.push(Prisma.sql`v."comunaId" = ${params.comunaId}`);
  }
  if (params.cityNeedle !== null) {
    conditions.push(
      Prisma.sql`lower(regexp_replace(normalize(v."city", NFD), ${COMBINING_MARKS_CLASS}, '', 'g')) LIKE ${`%${escapeLike(params.cityNeedle)}%`} ESCAPE '\\'`,
    );
  }
  return Prisma.join(conditions, ' AND ');
}

/** Página de ids ordenada (comunas del equipo primero) + total, en 2 consultas SQL. */
export async function findTeamVenuePage(db: Db, params: TeamVenuePageParams): Promise<TeamVenuePage> {
  const where = teamVenueWhere(params);
  const rows = await db.$queryRaw<TeamVenuePageRow[]>(Prisma.sql`
    SELECT v."id" AS "id", (tc."comunaId" IS NOT NULL) AS "inTeamComunas"
    FROM "venues" v
    LEFT JOIN "team_comunas" tc ON tc."teamId" = ${params.teamId} AND tc."comunaId" = v."comunaId"
    WHERE ${where}
    ORDER BY (CASE WHEN tc."comunaId" IS NOT NULL THEN 0 ELSE 1 END), v."createdAt" DESC, v."id" DESC
    LIMIT ${params.limit} OFFSET ${params.offset}`);
  const counted = await db.$queryRaw<{ total: number }[]>(Prisma.sql`
    SELECT count(*)::int AS "total" FROM "venues" v WHERE ${where}`);
  return { rows, total: counted[0]?.total ?? 0 };
}
