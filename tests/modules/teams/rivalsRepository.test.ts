import { prisma } from "../../../src/config/prisma";
import {
  ACCENTED_CHARS,
  BASE_CHARS,
  buildRivalsQueries,
  escapeLikePattern,
  findRivals,
  type RivalsQueryParams,
} from "../../../src/modules/teams/rivalsRepository";

/**
 * SCRUM-46: forma de la SQL de rivales (todo parametrizado) y mapeo de
 * resultados. La semántica real de la SQL se prueba en
 * tests/integration/rivals.int.test.ts (PG17).
 */
const PARAMS: RivalsQueryParams = {
  teamId: "team-1",
  userId: "user-1",
  sport: "futbol",
  search: null,
  limit: 20,
  offset: 0,
};

describe("rivalsRepository (SCRUM-46)", () => {
  describe("escapeLikePattern", () => {
    it("escapa %, _ y \\ (texto literal en ILIKE ... ESCAPE)", () => {
      expect(escapeLikePattern("100%_a\\b")).toBe("100\\%\\_a\\\\b");
      expect(escapeLikePattern("Ñuñoa FC")).toBe("Ñuñoa FC");
    });
  });

  it("el mapa de translate() es posición a posición", () => {
    expect([...ACCENTED_CHARS]).toHaveLength([...BASE_CHARS].length);
  });

  describe("buildRivalsQueries", () => {
    it("sin búsqueda: filtros, orden y paginación con TODO el input parametrizado", () => {
      const { page, total, teamHasComunas } = buildRivalsQueries(PARAMS);

      expect(page.text).toContain('FROM "Team" t');
      expect(page.text).toContain('t."archived" = false');
      expect(page.text).toContain('NOT EXISTS (SELECT 1 FROM "TeamMember" m');
      expect(page.text).toContain(
        'ORDER BY "sharedComunas" DESC, t."createdAt" DESC, t."id" COLLATE "C" ASC',
      );
      expect(page.text).toMatch(/LIMIT \$\d+ OFFSET \$\d+$/);
      expect(page.text).not.toContain("ILIKE");
      expect(page.values).toEqual([
        "team-1",
        "futbol",
        "team-1",
        "user-1",
        20,
        0,
      ]);
      expect(total.text).toContain('COUNT(*)::int AS "total"');
      expect(total.text).not.toContain("LIMIT");
      expect(total.values).toEqual(["futbol", "team-1", "user-1"]);
      expect(teamHasComunas.values).toEqual(["team-1"]);
    });

    it("con búsqueda: el patrón escapado va como parámetro (nunca en el texto SQL)", () => {
      const evil = `x%_'; DROP TABLE "Team"; --`;
      const { page, total } = buildRivalsQueries({ ...PARAMS, search: evil });

      expect(page.text).toContain("ILIKE translate(");
      expect(page.text).toContain("ESCAPE '\\'");
      expect(page.text).not.toContain("DROP TABLE");
      expect(total.text).not.toContain("DROP TABLE");
      const pattern = `%x\\%\\_'; DROP TABLE "Team"; --%`;
      expect(page.values).toContain(pattern);
      expect(total.values).toEqual([
        "futbol",
        "team-1",
        "user-1",
        ACCENTED_CHARS,
        BASE_CHARS,
        pattern,
        ACCENTED_CHARS,
        BASE_CHARS,
      ]);
    });
  });

  describe("findRivals", () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it("ejecuta las 3 consultas y normaliza números (COUNT puede llegar como bigint)", async () => {
      const createdAt = new Date("2026-01-01T00:00:00.000Z");
      const spy = jest
        .spyOn(prisma, "$queryRaw")
        .mockResolvedValueOnce([
          {
            id: "r1",
            name: "R1",
            sport: "futbol",
            logoUrl: null,
            createdAt,
            sharedComunas: BigInt(2),
          },
        ] as never)
        .mockResolvedValueOnce([{ total: BigInt(7) }] as never)
        .mockResolvedValueOnce([{ hasComunas: true }] as never);

      const result = await findRivals(PARAMS);

      expect(spy).toHaveBeenCalledTimes(3);
      expect(result).toEqual({
        rows: [
          {
            id: "r1",
            name: "R1",
            sport: "futbol",
            logoUrl: null,
            createdAt,
            sharedComunas: 2,
          },
        ],
        total: 7,
        teamHasComunas: true,
      });
    });

    it("filas vacías → total 0 y teamHasComunas false", async () => {
      jest
        .spyOn(prisma, "$queryRaw")
        .mockResolvedValueOnce([] as never)
        .mockResolvedValueOnce([] as never)
        .mockResolvedValueOnce([] as never);

      await expect(findRivals(PARAMS)).resolves.toEqual({
        rows: [],
        total: 0,
        teamHasComunas: false,
      });
    });
  });
});

describe("mapa de translate() de la búsqueda (review SCRUM-46)", () => {
  /** Emula en JS el translate() de Postgres con los mismos mapas. */
  function translate(text: string): string {
    const from = [...ACCENTED_CHARS];
    const to = [...BASE_CHARS];
    return [...text]
      .map((ch) => {
        const i = from.indexOf(ch);
        return i >= 0 ? to[i] : ch;
      })
      .join("");
  }

  it("ambos mapas tienen la misma longitud y cada letra mapea a su base NFD", () => {
    expect([...ACCENTED_CHARS]).toHaveLength([...BASE_CHARS].length);
    [...ACCENTED_CHARS].forEach((ch, i) =>
      expect(ch.normalize("NFD")[0]).toBe([...BASE_CHARS][i]),
    );
  });

  it.each([
    ["Conceição", "Conceicao"],
    ["ÑUÑOA", "NUNOA"],
    ["Pingüinos", "Pinguinos"],
    ["São João", "Sao Joao"],
  ])("%s → %s", (input, expected) => {
    expect(translate(input)).toBe(expected);
  });
});
