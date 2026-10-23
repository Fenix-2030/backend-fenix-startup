import type { Prisma } from '@prisma/client';
import {
  escapeLike,
  findTeamVenuePage,
  teamVenueWhere,
  type TeamVenuePageParams,
} from '../../../src/modules/venues/teamOrderQuery';

/**
 * SCRUM-47: forma de la SQL de forTeamId (unit, sin base). Que ordene y
 * pagine BIEN contra Postgres lo prueba tests/integration/venuesComuna.int.test.ts.
 */
const BASE: TeamVenuePageParams = {
  teamId: 'team-a',
  userId: 'user-1',
  includeArchived: false,
  sport: null,
  comunaId: null,
  cityNeedle: null,
  limit: 20,
  offset: 0,
};

function oneLine(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim();
}

describe('teamOrderQuery (SCRUM-47)', () => {
  it('escapeLike escapa \\, % y _', () => {
    expect(escapeLike('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
    expect(escapeLike('cordoba')).toBe('cordoba');
  });

  it('WHERE mínimo: solo no archivadas', () => {
    const where = teamVenueWhere(BASE);
    expect(oneLine(where.text)).toBe('v."archived" = false');
    expect(where.values).toEqual([]);
  });

  it('WHERE completo: archivadas propias, sport, comuna y city normalizada en SQL', () => {
    const where = teamVenueWhere({
      ...BASE,
      includeArchived: true,
      sport: 'futbol',
      comunaId: 'nunoa',
      cityNeedle: '50%_off',
    });
    const text = oneLine(where.text);
    expect(text).toContain('(v."archived" = false OR v."ownerId" = $1)');
    expect(text).toContain('$2 = ANY(v."sports")');
    expect(text).toContain('v."comunaId" = $3');
    expect(text).toContain(`lower(regexp_replace(normalize(v."city", NFD), $4, '', 'g')) LIKE $5 ESCAPE '\\'`);
    expect(where.values).toEqual(['user-1', 'futbol', 'nunoa', '[̀-ͯ]', '%50\\%\\_off%']);
  });

  it('findTeamVenuePage: página ordenada por comunas del equipo + createdAt desc, y total aparte', async () => {
    const queries: Prisma.Sql[] = [];
    const db = {
      $queryRaw: jest.fn(async (query: Prisma.Sql) => {
        queries.push(query);
        return queries.length === 1 ? [{ id: 'v1', inTeamComunas: true }] : [{ total: 7 }];
      }),
    };

    const result = await findTeamVenuePage(db as never, { ...BASE, sport: 'futbol', limit: 5, offset: 10 });

    expect(result).toEqual({ rows: [{ id: 'v1', inTeamComunas: true }], total: 7 });
    const [pageSql, countSql] = queries.map((q) => oneLine(q.text));
    expect(pageSql).toContain('FROM "venues" v LEFT JOIN "team_comunas" tc ON tc."teamId" = $1 AND tc."comunaId" = v."comunaId"');
    expect(pageSql).toContain(
      'ORDER BY (CASE WHEN tc."comunaId" IS NOT NULL THEN 0 ELSE 1 END), v."createdAt" DESC, v."id" DESC LIMIT $3 OFFSET $4',
    );
    expect(queries[0].values).toEqual(['team-a', 'futbol', 5, 10]);
    expect(countSql).toBe('SELECT count(*)::int AS "total" FROM "venues" v WHERE v."archived" = false AND $1 = ANY(v."sports")');
    expect(queries[1].values).toEqual(['futbol']);
  });

  it('findTeamVenuePage: sin fila de count → total 0', async () => {
    const db = { $queryRaw: jest.fn(async () => []) };
    await expect(findTeamVenuePage(db as never, BASE)).resolves.toEqual({ rows: [], total: 0 });
  });
});
