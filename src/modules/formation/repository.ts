import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { isBaseOf, isFormationFormat } from './rules';
import type { FormationSource } from './serialization';
import type { FormationSlotInput, SaveFormationInput } from './validation';

/**
 * SCRUM-203 · Acceso a datos de `team_formations`. Aislado, como
 * availability/repository: los tests unitarios lo reemplazan (el mock de Prisma
 * es fail-closed con `$queryRaw` desconocido) y la SQL real se prueba contra
 * PostgreSQL en tests/integration/formation.int.test.ts.
 */
type Tx = Prisma.TransactionClient;

export interface TeamFormationRecord {
  /** null = el equipo nunca guardó una formación. */
  formation: FormationSource | null;
  /** userId de los miembros ACTUALES, leídos en la misma sentencia. */
  memberIds: string[];
}

interface FormationRow {
  format: string | null;
  base: string | null;
  slots: unknown;
  updatedAt: Date | null;
  memberIds: string[];
}

/** Un elemento de `slots` tal como lo guarda la app; cualquier otra cosa se descarta. */
function parseSlots(raw: unknown): FormationSlotInput[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const out: FormationSlotInput[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      return null;
    }
    const { x, y, userId } = item as Record<string, unknown>;
    if (typeof x !== 'number' || typeof y !== 'number' || !(userId === null || typeof userId === 'string')) {
      return null;
    }
    out.push({ x, y, userId });
  }
  return out;
}

/** Formación + miembros actuales en UNA sentencia (un snapshot). 0 filas = el equipo no existe. */
export function buildReadFormationQuery(teamId: string): Prisma.Sql {
  return Prisma.sql`SELECT f."format", f."base", f."slots", f."updatedAt",
  ARRAY(SELECT tm."userId" FROM "TeamMember" tm WHERE tm."teamId" = t."id") AS "memberIds"
FROM "Team" t
LEFT JOIN "team_formations" f ON f."teamId" = t."id"
WHERE t."id" = ${teamId}`;
}

export async function readTeamFormation(teamId: string): Promise<TeamFormationRecord | null> {
  const rows = await prisma.$queryRaw<FormationRow[]>(buildReadFormationQuery(teamId));
  const row = rows[0];
  if (!row) {
    return null;
  }
  const memberIds = row.memberIds ?? [];
  const slots = parseSlots(row.slots);
  const format = row.format;
  if (!isFormationFormat(format) || !isBaseOf(format, row.base) || slots === null || row.updatedAt === null) {
    return { formation: null, memberIds };
  }
  return { formation: { format, base: row.base as string, slots, updatedAt: row.updatedAt }, memberIds };
}

/** userId de los miembros actuales (dentro de la transacción del guardado). */
export async function readMemberIds(tx: Tx, teamId: string): Promise<string[]> {
  const rows = await tx.$queryRaw<{ userId: string }[]>(
    Prisma.sql`SELECT "userId" FROM "TeamMember" WHERE "teamId" = ${teamId}`,
  );
  return rows.map((row) => row.userId);
}

/**
 * Crea o reemplaza la formación del equipo. `INSERT … ON CONFLICT` (no el upsert
 * de Prisma, que lee y después escribe): dos guardados concurrentes no chocan con
 * P2002; el segundo espera la fila del primero y la pisa entera.
 */
export async function upsertTeamFormation(
  tx: Tx,
  teamId: string,
  input: SaveFormationInput,
  updatedAt: Date,
): Promise<void> {
  const slots = JSON.stringify(input.slots.map(({ x, y, userId }) => ({ x, y, userId })));
  await tx.$executeRaw(
    Prisma.sql`INSERT INTO "team_formations" ("teamId", "format", "base", "slots", "updatedAt")
VALUES (${teamId}, ${input.format}, ${input.base}, ${slots}::jsonb, ${updatedAt})
ON CONFLICT ("teamId") DO UPDATE SET "format" = EXCLUDED."format", "base" = EXCLUDED."base",
  "slots" = EXCLUDED."slots", "updatedAt" = EXCLUDED."updatedAt"`,
  );
}
