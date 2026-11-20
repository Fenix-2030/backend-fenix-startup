import { Prisma } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { isAvailabilityDay, isAvailabilitySlot, type AvailabilityCell } from './rules';

/**
 * SCRUM-224 · Acceso a datos de la disponibilidad (tablas `user_availability`
 * y `user_availability_slots`). Aislado en este módulo, como rivalsRepository:
 * los tests unitarios lo reemplazan (el mock de Prisma es fail-closed con
 * `$queryRaw` desconocido) y la SQL real se prueba contra PostgreSQL en
 * tests/integration/availability.int.test.ts.
 *
 * Las dos lecturas son UNA sentencia cada una: en READ COMMITTED una sentencia
 * ve un único snapshot, así que nunca devuelven la cabecera de un guardado con
 * las casillas de otro, ni (en el resumen) miembros de un momento con casillas
 * de otro. No toman locks de fila.
 *
 * Privacidad: de otras personas se lee solo `userId`, `role` y `nombre`. El
 * correo NO se selecciona nunca. Todo input va parametrizado con `Prisma.sql`.
 */
type Tx = Prisma.TransactionClient;

export interface UserAvailabilityRecord {
  /** `null` = el usuario existe y nunca guardó su disponibilidad. */
  updatedAt: Date | null;
  slots: AvailabilityCell[];
}

export interface TeamMemberAvailabilityRecord {
  userId: string;
  role: string;
  name: string;
  /** Tiene cabecera: guardó su disponibilidad alguna vez (aunque sea vacía). */
  answered: boolean;
  slots: AvailabilityCell[];
}

interface UserAvailabilityRow {
  updatedAt: Date | null;
  day: number | null;
  slot: string | null;
}

interface TeamAvailabilityRow {
  userId: string;
  role: string;
  name: string;
  answered: boolean;
  day: number | null;
  slot: string | null;
}

/**
 * Casilla de una fila del LEFT JOIN; `null` si el usuario no tiene casillas.
 * Un valor fuera de dominio no puede existir (CHECK en la base): se descarta.
 */
function cellOf(row: { day: number | null; slot: string | null }): AvailabilityCell | null {
  const day = row.day === null ? null : Number(row.day);
  return isAvailabilityDay(day) && isAvailabilitySlot(row.slot) ? { day, slot: row.slot } : null;
}

/**
 * Parte de `users` para distinguir "no existe" (0 filas) de "nunca guardó"
 * (1 fila con todo NULL) en la misma sentencia.
 */
export function buildUserAvailabilityQuery(userId: string): Prisma.Sql {
  return Prisma.sql`SELECT a."updatedAt", s."day", s."slot"
FROM "users" u
LEFT JOIN "user_availability" a ON a."userId" = u."id"
LEFT JOIN "user_availability_slots" s ON s."userId" = a."userId"
WHERE u."id" = ${userId}`;
}

/** Miembros ACTUALES del equipo, cada uno con si respondió y sus casillas (una fila por casilla). */
export function buildTeamAvailabilityQuery(teamId: string): Prisma.Sql {
  return Prisma.sql`SELECT tm."userId", tm."role", u."nombre" AS "name", (a."userId" IS NOT NULL) AS "answered", s."day", s."slot"
FROM "TeamMember" tm
JOIN "users" u ON u."id" = tm."userId"
LEFT JOIN "user_availability" a ON a."userId" = tm."userId"
LEFT JOIN "user_availability_slots" s ON s."userId" = a."userId"
WHERE tm."teamId" = ${teamId}
ORDER BY tm."joinedAt" ASC, tm."userId" COLLATE "C" ASC`;
}

/** Disponibilidad del usuario; `null` si el usuario no existe. Las casillas vienen sin orden garantizado. */
export async function readUserAvailability(userId: string): Promise<UserAvailabilityRecord | null> {
  const rows = await prisma.$queryRaw<UserAvailabilityRow[]>(buildUserAvailabilityQuery(userId));
  if (rows.length === 0) {
    return null;
  }
  const slots: AvailabilityCell[] = [];
  for (const row of rows) {
    const cell = cellOf(row);
    if (cell) {
      slots.push(cell);
    }
  }
  return { updatedAt: rows[0].updatedAt ?? null, slots };
}

/**
 * REEMPLAZA (no suma) la disponibilidad del usuario y marca `updatedAt`.
 * Llamar SOLO dentro de una interactive transaction que ya tomó el lock de la
 * fila del usuario (`lockUserForUpdate`): ese lock serializa dos reemplazos
 * concurrentes del mismo usuario, así que acá no hay carreras entre el upsert,
 * el borrado y el alta. La cabecera se escribe siempre, también con
 * `slots: []`: es lo que registra que la persona respondió.
 */
export async function replaceUserAvailability(
  tx: Tx,
  userId: string,
  slots: readonly AvailabilityCell[],
  updatedAt: Date,
): Promise<void> {
  await tx.userAvailability.upsert({
    where: { userId },
    create: { userId, updatedAt },
    update: { updatedAt },
    select: { userId: true },
  });
  await tx.userAvailabilitySlot.deleteMany({ where: { userId } });
  if (slots.length > 0) {
    await tx.userAvailabilitySlot.createMany({
      data: slots.map((cell) => ({ userId, day: cell.day, slot: cell.slot })),
    });
  }
}

/**
 * Miembros actuales del equipo con su disponibilidad, en orden de ingreso
 * (`joinedAt` asc, `userId` como desempate, igual que la plantilla del equipo).
 * `[]` si el equipo no existe o no tiene miembros.
 */
export async function readTeamAvailability(teamId: string): Promise<TeamMemberAvailabilityRecord[]> {
  const rows = await prisma.$queryRaw<TeamAvailabilityRow[]>(buildTeamAvailabilityQuery(teamId));
  const members = new Map<string, TeamMemberAvailabilityRecord>();
  for (const row of rows) {
    let member = members.get(row.userId);
    if (!member) {
      member = { userId: row.userId, role: row.role, name: row.name, answered: row.answered === true, slots: [] };
      members.set(row.userId, member);
    }
    const cell = cellOf(row);
    if (cell) {
      member.slots.push(cell);
    }
  }
  return [...members.values()];
}
