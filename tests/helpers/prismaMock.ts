import { SET_LOCK_TIMEOUT_SQL } from '../../src/utils/dbLocks';
import { comunasCatalog } from './comunasCatalog';

/**
 * Mock del singleton de PrismaClient (src/config/prisma) para tests sin
 * Postgres real. Emula el comportamiento relevante del cliente: unicidad
 * (P2002) para email de usuario, (teamId,userId) y (matchId,teamId),
 * findUnique/findMany/update/updateMany/delete/count en memoria y
 * $transaction interactivo.
 *
 * SCRUM-39: `match.findMany/count/updateMany` evalúan el `where` de Prisma
 * (subset usado por el servicio: id, ownerId, status, AND/OR y relaciones
 * `teams.some.{side, team.members.some.{userId, role}}`). Un filtro no
 * soportado LANZA (fail-closed: el test se entera) y `match.findMany` sin
 * `where` también lanza (AC-17: prohibido listar sin filtro SQL).
 * SCRUM-43: `$queryRaw` emula SOLO los locks de fila de src/utils/dbLocks.ts
 * (Team FOR SHARE/FOR UPDATE, TeamMember FOR SHARE, matches propuestos FOR
 * UPDATE) devolviendo las filas que leería Postgres; cualquier otra SQL lanza.
 * Cada llamada queda registrada en `__rawLockLog()` para verificar el orden.
 * `$transaction(fn, options)` registra las opciones en `__transactionOptions()`.
 * SCRUM-45: catálogo `comuna` (las 52 filas parseadas del migration.sql real,
 * se recargan en cada reset) y joins `userComuna`/`teamComuna` con PK
 * compuesta (P2002) y FK hacia comuna/usuario/equipo (P2003). Sus `where`
 * soportan SOLO lo que usan los servicios; cualquier otro filtro LANZA.
 * `$queryRaw` emula además el lock `users FOR NO KEY UPDATE`.
 * SCRUM-47: `venue.comunaId` (nullable) con FK a comuna (P2003) en
 * create/update; `include` de venue soporta SOLO `{ comuna: true }` (otra
 * clave LANZA) y el where de venue suma `id` (`{ in }`) y `comunaId`. El SQL
 * del listado con forTeamId (src/modules/venues/teamOrderQuery.ts) NO se
 * emula: los tests unitarios mockean ese módulo.
 * SCRUM-197: `match` suma las columnas de cierre (closureStatus, resultHome,
 * resultAway, closedAt; el where acepta `closureStatus` y `lte` en fechas) y
 * existe `matchResultReport` (findMany por matchId o `matchId: { in }` desde SCRUM-199, findUnique y upsert por la
 * PK compuesta, con `select`). `$queryRaw` emula además el lock
 * `matches FOR NO KEY UPDATE`. El SQL del cara a cara
 * (src/modules/matches/headToHeadQuery.ts) NO se emula: se stubbea.
 * OJO: `$transaction` NO hace rollback (corre `fn` sobre el store): los
 * servicios validan todo ANTES de escribir; el rollback real se prueba en
 * tests/integration.
 * SCRUM-195: `notification.create` guarda en memoria (ver `__storedNotifications()`)
 * para que los flujos de partidos y del Muro, que notifican dentro de su
 * transacción, sigan corriendo sin Postgres; el resto del delegate es
 * spy-only. `teamMember.findFirst` soporta SOLO `{ teamId, role }` (capitán del
 * equipo). El lock `posts … FOR NO KEY UPDATE` de la notificación agrupada
 * devuelve `[]` (el mock no guarda publicaciones): la agrupación real se prueba
 * en tests/integration/notifications.int.test.ts.
 * SCRUM-226: `matchCallup` en memoria (PK compuesta → P2002; FKs a match_teams y
 * a TeamMember → P2003; borrar una membresía borra sus convocatorias, como el
 * CASCADE real). Su `where` soporta SOLO lo que usa el servicio (matchId, teamId,
 * userId con igualdad o `{ in }`, y el `OR` de "la respuesta cambia"); otra clave
 * LANZA. `notification.createMany` guarda en memoria como `create`.
 * `teamMember.findMany` acepta `userId: { in }`. `$queryRaw` emula además el lock
 * `matches FOR SHARE` (`match:share` en `__rawLockLog()`).
 * SCRUM-228: `matchAttendance` en memoria, con las mismas reglas que `matchCallup`
 * (PK compuesta → P2002; FKs → P2003; CASCADE al borrar la membresía) y un
 * `where` de matchId / teamId / userId (igualdad o `{ in }`); otra clave LANZA.
 * La integración real contra Postgres vive en tests/integration (*.int.test.ts).
 */
export interface StoredNotification {
  id: string;
  userId: string;
  type: string;
  category: string;
  actorId: string | null;
  actorCount: number;
  teamId: string | null;
  matchId: string | null;
  postId: string | null;
  commentId: string | null;
  readAt: Date | null;
  createdAt: Date;
}

export interface StoredUser {
  id: string;
  email: string;
  passwordHash: string | null;
  nombre: string;
  createdAt: Date;
  googleSub: string | null;
  sessionsValidAfter: Date | null;
}

export interface StoredTeam {
  id: string;
  name: string;
  sport: string;
  /** SCRUM-220: "f5" | "f7" | "f11" | null. */
  format: string | null;
  logoUrl: string | null;
  archived: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredTeamMember {
  id: string;
  teamId: string;
  userId: string;
  role: string;
  joinedAt: Date;
}

export interface StoredVenue {
  id: string;
  name: string;
  sports: string[];
  address: string;
  city: string;
  lat: number | null;
  lng: number | null;
  photos: string[];
  archived: boolean;
  ownerId: string;
  comunaId: string | null;
  /** SCRUM-222: precio (las 3 en null = sin precio). */
  pricePerHour: number | null;
  priceFormat: string | null;
  priceNote: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** `include` de venue soportado (SCRUM-47). */
interface VenueIncludeArgs {
  comuna?: boolean;
}

type VenueWithIncludes = StoredVenue & { comuna?: StoredComuna | null };

export interface StoredMatch {
  id: string;
  sport: string;
  venueId: string;
  startAt: Date;
  endAt: Date;
  status: string;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
  /** SCRUM-19: registro de cancelación (null/false salvo tras un DELETE). */
  cancelledAt: Date | null;
  cancelledById: string | null;
  lateCancellation: boolean;
  /** SCRUM-197: cierre (null = sin cerrar). */
  closureStatus: string | null;
  resultHome: number | null;
  resultAway: number | null;
  closedAt: Date | null;
  /** SCRUM-233: mensaje al capitán rival (null = sin mensaje). */
  message: string | null;
}

/** SCRUM-197: fila de match_result_reports. */
export interface StoredResultReport {
  matchId: string;
  teamId: string;
  reportedById: string | null;
  notPlayed: boolean;
  home: number | null;
  away: number | null;
  createdAt: Date;
  updatedAt: Date;
}

/** SCRUM-226: fila de match_callups. */
export interface StoredCallup {
  matchId: string;
  teamId: string;
  userId: string;
  role: string;
  response: string | null;
  respondedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/** SCRUM-228: fila de match_attendance. */
export interface StoredAttendance {
  matchId: string;
  teamId: string;
  userId: string;
  attended: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredMatchTeam {
  matchId: string;
  teamId: string;
  side: string | null;
}

export interface StoredComuna {
  id: string;
  nombre: string;
  region: string;
}

export interface StoredUserComuna {
  userId: string;
  comunaId: string;
}

export interface StoredTeamComuna {
  teamId: string;
  comunaId: string;
}

const usersByEmail = new Map<string, StoredUser>();
const usersById = new Map<string, StoredUser>();
const teamsById = new Map<string, StoredTeam>();
const teamMembersById = new Map<string, StoredTeamMember>();
const venuesById = new Map<string, StoredVenue>();
const matchesById = new Map<string, StoredMatch>();
const matchTeamsById = new Map<string, StoredMatchTeam>();
const resultReportsByKey = new Map<string, StoredResultReport>();
const callups: StoredCallup[] = [];
const attendance: StoredAttendance[] = [];
const comunasById = new Map<string, StoredComuna>();
const userComunasByKey = new Map<string, StoredUserComuna>();
const teamComunasByKey = new Map<string, StoredTeamComuna>();
const notifications: StoredNotification[] = [];
let idCounter = 0;
let teamCounter = 0;
let memberCounter = 0;
let venueCounter = 0;
let matchCounter = 0;
let createError: Error | null = null;
const rawLockLog: string[] = [];
let lockTimeoutSets = 0;
const transactionOptions: (object | undefined)[] = [];

const FIXED_CREATED_AT = new Date('2026-10-20T12:00:00.000Z');
const FIXED_UPDATED_AT = new Date('2026-10-20T13:00:00.000Z');
const FIXED_JOINED_AT = new Date('2026-10-20T12:00:00.000Z');

/** Fuerza que el próximo user.create lance este error (para simular fallas no-P2002). */
export function __setCreateError(error: Error | null): void {
  createError = error;
}

function uniqueConstraintError(fields: string): Error {
  const error = new Error(`Unique constraint failed on the fields: (\`${fields}\`)`) as Error & {
    code?: string;
  };
  error.code = 'P2002';
  return error;
}

function foreignKeyError(field: string): Error {
  const error = new Error(`Foreign key constraint violated on the field: \`${field}\``) as Error & {
    code?: string;
  };
  error.code = 'P2003';
  return error;
}

function recordNotFoundError(): Error {
  const error = new Error('An operation failed because it depends on one or more records that were required but not found.') as Error & {
    code?: string;
  };
  error.code = 'P2025';
  return error;
}

/** Filtro de updateMany/deleteMany de TeamMember (teamId + userId/role opcionales). */
function memberMatches(
  member: StoredTeamMember,
  where: { teamId: string; userId?: string; role?: string },
): boolean {
  return (
    member.teamId === where.teamId &&
    (where.userId === undefined || member.userId === where.userId) &&
    (where.role === undefined || member.role === where.role)
  );
}

/**
 * SCRUM-170: delegates del Muro (post, postComment, postCheer) y
 * `userComuna.count` NO se emulan en memoria: sus consultas (OR de visibilidad,
 * cursor, `_count`, selects filtrados) se prueban contra Postgres real en
 * tests/integration/posts*.int.test.ts. Los tests unitarios los stubbean con
 * `jest.spyOn`; sin stub LANZAN (fail-closed).
 */
type SpyOnlyMethod = (...args: unknown[]) => Promise<never>;
type SpyOnlyDelegate = Record<
  'findMany' | 'findFirst' | 'findUnique' | 'create' | 'count' | 'deleteMany' | 'createMany' | 'upsert',
  SpyOnlyMethod
>;

function spyOnlyMethod(name: string): SpyOnlyMethod {
  return async () => {
    throw new Error(`prismaMock: ${name} no se emula; stubbéalo con jest.spyOn`);
  };
}

function spyOnlyDelegate(model: string): SpyOnlyDelegate {
  const methods = ['findMany', 'findFirst', 'findUnique', 'create', 'count', 'deleteMany', 'createMany', 'upsert'] as const;
  return Object.fromEntries(methods.map((m) => [m, spyOnlyMethod(`${model}.${m}`)])) as SpyOnlyDelegate;
}

/**
 * SCRUM-193: enlaces de invitación en memoria. `where` soporta SOLO lo que usan
 * los servicios (id, token, teamId, `revokedAt: null`, `expiresAt: { gt }`);
 * otra clave LANZA. El índice único parcial (un enlace sin anular por equipo) y
 * la unicidad del token se emulan con P2002. `findUnique` admite `include: { team: true }`.
 */
export interface StoredInviteLink {
  id: string;
  teamId: string;
  token: string;
  createdById: string;
  expiresAt: Date;
  revokedAt: Date | null;
  createdAt: Date;
}

interface InviteLinkWhere {
  id?: string;
  token?: string;
  teamId?: string;
  revokedAt?: null;
  expiresAt?: { gt: Date };
}

const inviteLinks: StoredInviteLink[] = [];
const INVITE_LINK_WHERE_KEYS = new Set(['id', 'token', 'teamId', 'revokedAt', 'expiresAt']);

function inviteLinkMatches(row: StoredInviteLink, where: InviteLinkWhere): boolean {
  const unsupported = Object.keys(where).find((key) => !INVITE_LINK_WHERE_KEYS.has(key));
  if (unsupported) {
    throw new Error(`prismaMock: teamInviteLink where no soportado: ${unsupported}`);
  }
  return (
    (where.id === undefined || row.id === where.id) &&
    (where.token === undefined || row.token === where.token) &&
    (where.teamId === undefined || row.teamId === where.teamId) &&
    (!('revokedAt' in where) || row.revokedAt === null) &&
    (where.expiresAt === undefined || row.expiresAt.getTime() > where.expiresAt.gt.getTime())
  );
}

function insertInviteLink(data: Omit<StoredInviteLink, 'id' | 'revokedAt'> & { revokedAt?: Date | null }): StoredInviteLink {
  if (inviteLinks.some((row) => row.token === data.token)) {
    throw uniqueConstraintError('token');
  }
  const revokedAt = data.revokedAt ?? null;
  if (revokedAt === null && inviteLinks.some((row) => row.teamId === data.teamId && row.revokedAt === null)) {
    throw uniqueConstraintError('teamId');
  }
  const row: StoredInviteLink = { ...data, id: `mock-invite-link-${inviteLinks.length + 1}`, revokedAt };
  inviteLinks.push(row);
  return row;
}

/**
 * SCRUM-226: convocatorias en memoria. `where` = matchId / teamId / userId
 * (igualdad o `{ in }`) y, solo en updateMany, el `OR` de "la respuesta cambia"
 * (`[{ response: null }, { response: { not: x } }]`). Otra clave LANZA.
 */
interface CallupWhere {
  matchId?: string;
  teamId?: string;
  userId?: string | { in: string[] };
  OR?: [{ response: null }, { response: { not: string } }];
}

const CALLUP_WHERE_KEYS = new Set(['matchId', 'teamId', 'userId', 'OR']);

function callupMatches(row: StoredCallup, where: CallupWhere): boolean {
  const unsupported = Object.keys(where).find((key) => !CALLUP_WHERE_KEYS.has(key));
  if (unsupported) {
    throw new Error(`prismaMock: matchCallup where no soportado: ${unsupported}`);
  }
  if (where.OR !== undefined) {
    const [isNull, changed] = where.OR;
    if (where.OR.length !== 2 || isNull?.response !== null || typeof changed?.response?.not !== 'string') {
      throw new Error('prismaMock: matchCallup OR no soportado');
    }
    if (row.response !== null && row.response === changed.response.not) {
      return false;
    }
  }
  return (
    (where.matchId === undefined || row.matchId === where.matchId) &&
    (where.teamId === undefined || row.teamId === where.teamId) &&
    (where.userId === undefined || matchScalar(row.userId, where.userId))
  );
}

function selectCallupFields(row: StoredCallup, select: Record<string, boolean> | undefined): Partial<StoredCallup> {
  if (!select) {
    return { ...row };
  }
  const out: Record<string, unknown> = {};
  for (const [field, enabled] of Object.entries(select)) {
    if (!enabled) continue;
    if (!(field in row)) {
      throw new Error(`prismaMock: matchCallup select no soportado: ${field}`);
    }
    out[field] = (row as unknown as Record<string, unknown>)[field];
  }
  return out as Partial<StoredCallup>;
}

function insertCallup(data: Pick<StoredCallup, 'matchId' | 'teamId' | 'userId' | 'role'> & Partial<StoredCallup>): StoredCallup {
  if (callups.some((row) => row.matchId === data.matchId && row.teamId === data.teamId && row.userId === data.userId)) {
    throw uniqueConstraintError('matchId_teamId_userId');
  }
  if (!matchTeamsById.has(`${data.matchId}\u0000${data.teamId}`)) {
    throw foreignKeyError('match_callups_matchId_teamId_fkey');
  }
  if (!findMember(data.teamId, data.userId)) {
    throw foreignKeyError('match_callups_teamId_userId_fkey');
  }
  const row: StoredCallup = {
    response: null,
    respondedAt: null,
    createdAt: FIXED_CREATED_AT,
    updatedAt: FIXED_CREATED_AT,
    ...data,
  };
  callups.push(row);
  return row;
}

/** Emula el ON DELETE CASCADE de match_callups y match_attendance → TeamMember. */
function cascadeMemberDelete(member: StoredTeamMember): void {
  for (const rows of [callups, attendance]) {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i].teamId === member.teamId && rows[i].userId === member.userId) {
        rows.splice(i, 1);
      }
    }
  }
}

/** SCRUM-228: `where` de matchAttendance (igualdad o `{ in }` en userId). Otra clave LANZA. */
interface AttendanceWhere {
  matchId?: string;
  teamId?: string;
  userId?: string | { in: string[] };
}

const ATTENDANCE_WHERE_KEYS = new Set(['matchId', 'teamId', 'userId']);

function attendanceMatches(row: StoredAttendance, where: AttendanceWhere): boolean {
  const unsupported = Object.keys(where).find((key) => !ATTENDANCE_WHERE_KEYS.has(key));
  if (unsupported) {
    throw new Error(`prismaMock: matchAttendance where no soportado: ${unsupported}`);
  }
  return (
    (where.matchId === undefined || row.matchId === where.matchId) &&
    (where.teamId === undefined || row.teamId === where.teamId) &&
    (where.userId === undefined || matchScalar(row.userId, where.userId))
  );
}

function insertAttendance(
  data: Pick<StoredAttendance, 'matchId' | 'teamId' | 'userId' | 'attended'> & Partial<StoredAttendance>,
): StoredAttendance {
  if (attendance.some((row) => row.matchId === data.matchId && row.teamId === data.teamId && row.userId === data.userId)) {
    throw uniqueConstraintError('matchId_teamId_userId');
  }
  if (!matchTeamsById.has(`${data.matchId}\u0000${data.teamId}`)) {
    throw foreignKeyError('match_attendance_matchId_teamId_fkey');
  }
  if (!findMember(data.teamId, data.userId)) {
    throw foreignKeyError('match_attendance_teamId_userId_fkey');
  }
  const row: StoredAttendance = { createdAt: FIXED_CREATED_AT, updatedAt: FIXED_CREATED_AT, ...data };
  attendance.push(row);
  return row;
}

const matchAttendanceDelegate = {
  async findMany(args: { where: AttendanceWhere; select?: Record<string, boolean> }): Promise<StoredAttendance[]> {
    const unsupported = Object.keys(args.select ?? {}).find((field) => !['userId', 'attended'].includes(field));
    if (unsupported) {
      throw new Error(`prismaMock: matchAttendance select no soportado: ${unsupported}`);
    }
    return attendance.filter((row) => attendanceMatches(row, args.where)).map((row) => ({ ...row }));
  },
  async createMany(args: {
    data: (Pick<StoredAttendance, 'matchId' | 'teamId' | 'userId' | 'attended'> & Partial<StoredAttendance>)[];
  }): Promise<{ count: number }> {
    args.data.forEach((data) => insertAttendance(data));
    return { count: args.data.length };
  },
  async updateMany(args: { where: AttendanceWhere; data: Partial<StoredAttendance> }): Promise<{ count: number }> {
    const rows = attendance.filter((row) => attendanceMatches(row, args.where));
    rows.forEach((row) => Object.assign(row, args.data, { updatedAt: FIXED_UPDATED_AT }));
    return { count: rows.length };
  },
  async deleteMany(args: { where: AttendanceWhere }): Promise<{ count: number }> {
    let count = 0;
    for (let i = attendance.length - 1; i >= 0; i -= 1) {
      if (attendanceMatches(attendance[i], args.where)) {
        attendance.splice(i, 1);
        count += 1;
      }
    }
    return { count };
  },
};

const matchCallupDelegate = {
  async findMany(args: {
    where: CallupWhere;
    select?: Record<string, boolean>;
    orderBy?: Record<string, 'asc' | 'desc'>[];
  }): Promise<Partial<StoredCallup>[]> {
    const rows = callups.filter((row) => callupMatches(row, args.where));
    for (const order of [...(args.orderBy ?? [])].reverse()) {
      const [[field, direction]] = Object.entries(order);
      const sign = direction === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const left = (a as unknown as Record<string, string>)[field];
        const right = (b as unknown as Record<string, string>)[field];
        return left === right ? 0 : left < right ? -sign : sign;
      });
    }
    return rows.map((row) => selectCallupFields(row, args.select));
  },
  async findUnique(args: {
    where: { matchId_teamId_userId: { matchId: string; teamId: string; userId: string } };
    select?: Record<string, boolean>;
  }): Promise<Partial<StoredCallup> | null> {
    const row = callups.find((candidate) => callupMatches(candidate, args.where.matchId_teamId_userId));
    return row ? selectCallupFields(row, args.select) : null;
  },
  async createMany(args: {
    data: (Pick<StoredCallup, 'matchId' | 'teamId' | 'userId' | 'role'> & Partial<StoredCallup>)[];
  }): Promise<{ count: number }> {
    args.data.forEach((data) => insertCallup(data));
    return { count: args.data.length };
  },
  async updateMany(args: { where: CallupWhere; data: Partial<StoredCallup> }): Promise<{ count: number }> {
    // Síncrono dentro de la llamada: emula la atomicidad del UPDATE … WHERE.
    const rows = callups.filter((row) => callupMatches(row, args.where));
    rows.forEach((row) => Object.assign(row, args.data, { updatedAt: FIXED_UPDATED_AT }));
    return { count: rows.length };
  },
  async deleteMany(args: { where: CallupWhere }): Promise<{ count: number }> {
    let count = 0;
    for (let i = callups.length - 1; i >= 0; i -= 1) {
      if (callupMatches(callups[i], args.where)) {
        callups.splice(i, 1);
        count += 1;
      }
    }
    return { count };
  },
};

const teamInviteLinkDelegate = {
  async findFirst(args: { where: InviteLinkWhere }): Promise<StoredInviteLink | null> {
    return inviteLinks.find((row) => inviteLinkMatches(row, args.where)) ?? null;
  },
  async findUnique(args: {
    where: { id?: string; token?: string };
    include?: { team?: boolean };
    select?: object;
  }): Promise<(StoredInviteLink & { team?: StoredTeam | null }) | null> {
    const row = inviteLinks.find((candidate) => inviteLinkMatches(candidate, args.where));
    if (!row) {
      return null;
    }
    return args.include?.team ? { ...row, team: teamsById.get(row.teamId) ?? null } : row;
  },
  async update(args: { where: { id: string }; data: Partial<StoredInviteLink> }): Promise<StoredInviteLink> {
    const row = inviteLinks.find((candidate) => candidate.id === args.where.id);
    if (!row) {
      throw new Error(`prismaMock: teamInviteLink.update sin fila: ${args.where.id}`);
    }
    Object.assign(row, args.data);
    return row;
  },
  async updateMany(args: { where: InviteLinkWhere; data: Partial<StoredInviteLink> }): Promise<{ count: number }> {
    const rows = inviteLinks.filter((row) => inviteLinkMatches(row, args.where));
    rows.forEach((row) => Object.assign(row, args.data));
    return { count: rows.length };
  },
  async create(args: { data: Omit<StoredInviteLink, 'id' | 'revokedAt'> & { revokedAt?: Date | null } }): Promise<StoredInviteLink> {
    return insertInviteLink(args.data);
  },
};

interface MockClient {
  user: {
    create(args: {
      data: { email: string; passwordHash: string | null; nombre: string; googleSub?: string | null };
    }): Promise<StoredUser>;
    findUnique(args: { where: { email?: string; id?: string; googleSub?: string } }): Promise<StoredUser | null>;
    update(args: {
      where: { id: string };
      data: Partial<Pick<StoredUser, 'passwordHash' | 'googleSub' | 'sessionsValidAfter' | 'nombre'>>;
    }): Promise<StoredUser>;
  };
  team: {
    create(args: {
      data: { name: string; sport: string; logoUrl?: string | null; format?: string | null };
    }): Promise<StoredTeam>;
    findUnique(args: { where: { id: string } }): Promise<StoredTeam | null>;
    update(args: { where: { id: string }; data: Partial<StoredTeam> }): Promise<StoredTeam>;
  };
  teamMember: {
    create(args: {
      data: { teamId: string; userId: string; role?: string };
    }): Promise<StoredTeamMember>;
    findUnique(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember | null>;
    findMany(args: {
      where?: { teamId?: string | { in: string[] }; userId?: string | { in: string[] } };
      include?: { team?: boolean | object; user?: boolean | object };
      select?: object;
      orderBy?: object;
    }): Promise<(StoredTeamMember & { team?: StoredTeam; user?: StoredUser })[]>;
    findFirst(args: { where: { teamId: string; role: string }; select?: object }): Promise<StoredTeamMember | null>;
    update(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
      data: { role?: string };
    }): Promise<StoredTeamMember>;
    updateMany(args: {
      where: { teamId: string; userId?: string; role?: string };
      data: { role?: string };
    }): Promise<{ count: number }>;
    delete(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember>;
    deleteMany(args: {
      where: { teamId: string; userId?: string; role?: string };
    }): Promise<{ count: number }>;
    count(args: { where: { teamId: string } }): Promise<number>;
  };
  venue: {
    create(args: {
      data: {
        name: string;
        sports: string[];
        address: string;
        city: string;
        lat?: number | null;
        lng?: number | null;
        photos?: string[];
        comunaId?: string | null;
        ownerId: string;
        pricePerHour?: number | null;
        priceFormat?: string | null;
        priceNote?: string | null;
      };
      include?: VenueIncludeArgs;
    }): Promise<VenueWithIncludes>;
    findUnique(args: { where: { id: string }; include?: VenueIncludeArgs }): Promise<VenueWithIncludes | null>;
    findMany(args: {
      where?: Record<string, unknown>;
      orderBy?: object;
      include?: VenueIncludeArgs;
      skip?: number;
      take?: number;
    }): Promise<VenueWithIncludes[]>;
    update(args: {
      where: { id: string };
      data: Partial<StoredVenue>;
      include?: VenueIncludeArgs;
    }): Promise<VenueWithIncludes>;
    updateMany(args: {
      where: { id: string; ownerId?: string; archived?: boolean; lat?: number | null; lng?: number | null };
      data: Partial<StoredVenue>;
    }): Promise<{ count: number }>;
    count(args: { where?: Record<string, unknown> }): Promise<number>;
  };
  match: {
    create(args: {
      data: {
        sport: string;
        venueId: string;
        startAt: Date;
        endAt: Date;
        ownerId: string;
        status?: string;
        message?: string | null;
      };
    }): Promise<StoredMatch>;
    findUnique(args: {
      where: { id: string };
      include?: MatchIncludeArgs;
    }): Promise<(StoredMatch & MatchIncludes) | null>;
    findMany(args: {
      where?: Record<string, unknown>;
      include?: MatchIncludeArgs;
      select?: Record<string, boolean>;
      orderBy?: Record<string, 'asc' | 'desc'>[];
      skip?: number;
      take?: number;
    }): Promise<(StoredMatch & MatchIncludes)[] | Partial<StoredMatch>[]>;
    findFirst(args: {
      where: Record<string, unknown>;
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredMatch> | null>;
    count(args: { where?: Record<string, unknown> }): Promise<number>;
    update(args: { where: { id: string }; data: Partial<StoredMatch> }): Promise<StoredMatch>;
    updateMany(args: { where: Record<string, unknown>; data: Partial<StoredMatch> }): Promise<{ count: number }>;
  };
  matchTeam: {
    create(args: { data: { matchId: string; teamId: string; side?: string | null } }): Promise<StoredMatchTeam>;
    deleteMany(args: { where: { matchId: string } }): Promise<{ count: number }>;
  };
  matchResultReport: {
    findMany(args: {
      where: { matchId: string | { in: string[] } };
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredResultReport>[]>;
    count(args: { where: { matchId: string } }): Promise<number>;
    findUnique(args: {
      where: { matchId_teamId: { matchId: string; teamId: string } };
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredResultReport> | null>;
    upsert(args: {
      where: { matchId_teamId: { matchId: string; teamId: string } };
      create: ResultReportData & { matchId: string; teamId: string };
      update: ResultReportData;
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredResultReport>>;
  };
  comuna: {
    findMany(args?: { where?: Record<string, unknown>; select?: object }): Promise<StoredComuna[]>;
  };
  userComuna: {
    findMany(args: {
      where: Record<string, unknown>;
      include?: { comuna?: boolean };
    }): Promise<(StoredUserComuna & { comuna?: StoredComuna | null })[]>;
    createMany(args: { data: StoredUserComuna[] }): Promise<{ count: number }>;
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
    count(args: { where: Record<string, unknown> }): Promise<number>;
  };
  teamComuna: {
    findMany(args: {
      where: Record<string, unknown>;
      include?: { comuna?: boolean };
    }): Promise<(StoredTeamComuna & { comuna?: StoredComuna | null })[]>;
    createMany(args: { data: StoredTeamComuna[] }): Promise<{ count: number }>;
    deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
  };
  teamInviteLink: typeof teamInviteLinkDelegate;
  matchCallup: typeof matchCallupDelegate;
  matchAttendance: typeof matchAttendanceDelegate;
  post: SpyOnlyDelegate;
  postComment: SpyOnlyDelegate;
  postCheer: SpyOnlyDelegate;
  notification: Omit<SpyOnlyDelegate, 'create' | 'createMany'> &
    Record<'groupBy' | 'updateMany' | 'update', SpyOnlyMethod> & {
      create(args: { data: Partial<StoredNotification> & Pick<StoredNotification, 'userId' | 'type' | 'category'> }): Promise<StoredNotification>;
      createMany(args: {
        data: (Partial<StoredNotification> & Pick<StoredNotification, 'userId' | 'type' | 'category'>)[];
      }): Promise<{ count: number }>;
    };
  $disconnect(): Promise<void>;
  $transaction<T>(fn: (tx: MockClient) => Promise<T>, options?: object): Promise<T>;
  $queryRaw<T = unknown>(query: RawQuery): Promise<T>;
  $executeRawUnsafe(sql: string): Promise<number>;
}

/** SCRUM-197: datos de un reporte de resultado (create/update del upsert). */
interface ResultReportData {
  reportedById: string | null;
  notPlayed: boolean;
  home: number | null;
  away: number | null;
}

function reportKey(matchId: string, teamId: string): string {
  return `${matchId}\u0000${teamId}`;
}

/** Proyección `select` de un reporte (copia); campo desconocido → lanza. */
function selectReportFields(report: StoredResultReport, select: Record<string, boolean> | undefined): Partial<StoredResultReport> {
  if (!select) {
    return { ...report };
  }
  const out: Record<string, unknown> = {};
  for (const [field, enabled] of Object.entries(select)) {
    if (!enabled) continue;
    if (!(field in report)) {
      throw new Error(`prismaMock: select de matchResultReport no soportado: ${field}`);
    }
    out[field] = report[field as keyof StoredResultReport];
  }
  return out as Partial<StoredResultReport>;
}

/** Shape mínimo de `Prisma.sql` (`text` con placeholders $n + valores). */
interface RawQuery {
  text: string;
  values: unknown[];
}

/** Shape de `include` de match que usan los servicios (venue y teams incluidos). */
interface MatchIncludeArgs {
  venue?: boolean | object;
  teams?: boolean | { include?: { team?: boolean | object } };
}

interface MatchIncludes {
  venue?: StoredVenue | null;
  teams?: (StoredMatchTeam & { team?: StoredTeam | null })[];
}

function findMember(teamId: string, userId: string): StoredTeamMember | null {
  for (const member of teamMembersById.values()) {
    if (member.teamId === teamId && member.userId === userId) {
      return member;
    }
  }
  return null;
}

/**
 * Emula el where de `venue.findMany/count`: AND/OR anidados, `archived`,
 * `ownerId`, `city: { contains, mode: 'insensitive' }` (case-insensitive) y
 * `sports: { has }`. Un filtro no reconocido no matchea (fail-closed).
 */
function matchVenueFilters(venue: StoredVenue, filters: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filters)) {
    if (key === 'AND') {
      if (!Array.isArray(cond)) {
        return false;
      }
      for (const sub of cond) {
        if (!matchVenueFilters(venue, sub as Record<string, unknown>)) {
          return false;
        }
      }
      continue;
    }
    if (key === 'OR') {
      if (!Array.isArray(cond)) {
        return false;
      }
      const any = cond.some((sub) => matchVenueFilters(venue, sub as Record<string, unknown>));
      if (!any) {
        return false;
      }
      continue;
    }
    if (key === 'archived') {
      if (venue.archived !== cond) {
        return false;
      }
      continue;
    }
    if (key === 'ownerId') {
      if (venue.ownerId !== cond) {
        return false;
      }
      continue;
    }
    if (key === 'id' || key === 'comunaId') {
      // SCRUM-47: `id: { in }` (carga de la página de forTeamId) y `comunaId` exacto.
      if (!matchScalar(venue[key], cond)) {
        return false;
      }
      continue;
    }
    if (key === 'city') {
      const cityCond = cond as { contains?: string };
      if (typeof cityCond?.contains === 'string') {
        const needle = cityCond.contains.toLowerCase();
        if (!venue.city.toLowerCase().includes(needle)) {
          return false;
        }
      }
      continue;
    }
    if (key === 'sports') {
      const sportsCond = cond as { has?: string };
      if (typeof sportsCond?.has === 'string' && !venue.sports.includes(sportsCond.has)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

/** Copia de una cancha (sin aliasear los arrays del store) + includes soportados. */
function venueOut(venue: StoredVenue, include?: VenueIncludeArgs): VenueWithIncludes {
  const out: VenueWithIncludes = { ...venue, sports: [...venue.sports], photos: [...venue.photos] };
  if (include) {
    const unsupported = Object.keys(include).filter((key) => key !== 'comuna');
    if (unsupported.length > 0) {
      throw new Error(`prismaMock: include de venue no soportado: ${unsupported.join(',')}`);
    }
    if (include.comuna) {
      const comuna = venue.comunaId !== null ? comunasById.get(venue.comunaId) : undefined;
      out.comuna = comuna ? { ...comuna } : null;
    }
  }
  return out;
}

/** FK venues.comunaId → comunas (P2003), como Postgres. */
function assertVenueComunaFk(comunaId: string | null | undefined): void {
  if (comunaId !== undefined && comunaId !== null && !comunasById.has(comunaId)) {
    throw foreignKeyError('venues_comunaId_fkey (index)');
  }
}

function filterVenues(where: Record<string, unknown> | undefined): StoredVenue[] {
  if (!where || Object.keys(where).length === 0) {
    return [...venuesById.values()];
  }
  return [...venuesById.values()].filter((venue) => matchVenueFilters(venue, where));
}

/** Evalúa un filtro escalar de Prisma: igualdad, `{ in: [...] }` o `{ not: x }`. */
function matchScalar(value: unknown, cond: unknown): boolean {
  if (typeof cond === 'object' && cond !== null) {
    const keys = Object.keys(cond);
    if (keys.length === 1 && keys[0] === 'in' && Array.isArray((cond as { in: unknown[] }).in)) {
      return (cond as { in: unknown[] }).in.includes(value);
    }
    if (keys.length === 1 && keys[0] === 'not') {
      return value !== (cond as { not: unknown }).not;
    }
    if (
      keys.length === 1 &&
      (keys[0] === 'gt' || keys[0] === 'gte' || keys[0] === 'lt' || keys[0] === 'lte') &&
      value instanceof Date
    ) {
      const bound = (cond as Record<string, unknown>)[keys[0]];
      if (!(bound instanceof Date)) {
        throw new Error('prismaMock: gt/gte/lt solo soporta Date');
      }
      if (keys[0] === 'gt') return value.getTime() > bound.getTime();
      if (keys[0] === 'gte') return value.getTime() >= bound.getTime();
      if (keys[0] === 'lte') return value.getTime() <= bound.getTime();
      return value.getTime() < bound.getTime();
    }
    throw new Error(`prismaMock: filtro escalar no soportado ${JSON.stringify(cond)}`);
  }
  return value === cond;
}

/** `team: { archived?, members: { some: { userId, role? } } }` (subset usado por matches). */
function matchTeamFilter(teamId: string, filter: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === 'archived') {
      const team = teamsById.get(teamId);
      if (!team || team.archived !== cond) return false;
      continue;
    }
    if (key !== 'members') {
      throw new Error(`prismaMock: filtro de team no soportado: ${key}`);
    }
    const some = (cond as { some?: Record<string, unknown> }).some;
    if (!some) {
      throw new Error('prismaMock: members solo soporta { some }');
    }
    const any = [...teamMembersById.values()].some((member) => {
      if (member.teamId !== teamId) return false;
      for (const [mKey, mCond] of Object.entries(some)) {
        if (mKey !== 'userId' && mKey !== 'role') {
          throw new Error(`prismaMock: filtro de member no soportado: ${mKey}`);
        }
        if (!matchScalar(member[mKey as 'userId' | 'role'], mCond)) return false;
      }
      return true;
    });
    if (!any) return false;
  }
  return true;
}

/** `teams: { some: { side?, teamId?, team? } }`. */
function matchMatchTeamFilter(link: StoredMatchTeam, filter: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    if (key === 'side' || key === 'teamId') {
      if (!matchScalar(link[key], cond)) return false;
      continue;
    }
    if (key === 'team') {
      if (!matchTeamFilter(link.teamId, cond as Record<string, unknown>)) return false;
      continue;
    }
    throw new Error(`prismaMock: filtro de match_teams no soportado: ${key}`);
  }
  return true;
}

/**
 * Emula el `where` de match (findMany/findFirst/count/updateMany): id, ownerId,
 * status, venueId (igualdad o `in`), startAt/endAt (`gt`/`gte`/`lt`), AND/OR y `teams.some`. Filtro desconocido → lanza.
 */
function matchMatchWhere(match: StoredMatch, where: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === 'AND' || key === 'OR') {
      if (!Array.isArray(cond)) {
        throw new Error(`prismaMock: ${key} debe ser array`);
      }
      const results = cond.map((sub) => matchMatchWhere(match, sub as Record<string, unknown>));
      if (key === 'AND' ? !results.every(Boolean) : !results.some(Boolean)) return false;
      continue;
    }
    if (
      key === 'id' ||
      key === 'ownerId' ||
      key === 'status' ||
      key === 'startAt' ||
      key === 'endAt' ||
      key === 'venueId' ||
      key === 'closureStatus'
    ) {
      if (!matchScalar(match[key], cond)) return false;
      continue;
    }
    if (key === 'teams') {
      const relation = cond as { some?: Record<string, unknown>; none?: Record<string, unknown> };
      const unsupported = Object.keys(relation).filter((k) => k !== 'some' && k !== 'none');
      if (unsupported.length > 0 || (!relation.some && !relation.none)) {
        throw new Error('prismaMock: teams solo soporta { some, none }');
      }
      const links = findMatchTeams(match.id);
      if (relation.some && !links.some((link) => matchMatchTeamFilter(link, relation.some!))) return false;
      if (relation.none && links.some((link) => matchMatchTeamFilter(link, relation.none!))) return false;
      continue;
    }
    throw new Error(`prismaMock: filtro de match no soportado: ${key}`);
  }
  return true;
}

function filterMatches(where: Record<string, unknown> | undefined): StoredMatch[] {
  return [...matchesById.values()].filter((match) => matchMatchWhere(match, where ?? {}));
}

/** Orden de match: soporta `[{ campo: 'asc'|'desc' }, ...]` sobre campos escalares. */
function compareMatches(a: StoredMatch, b: StoredMatch, orderBy: Record<string, 'asc' | 'desc'>[]): number {
  for (const clause of orderBy) {
    for (const [field, dir] of Object.entries(clause)) {
      const av = a[field as keyof StoredMatch];
      const bv = b[field as keyof StoredMatch];
      const an = av instanceof Date ? av.getTime() : av;
      const bn = bv instanceof Date ? bv.getTime() : bv;
      if (an === bn) continue;
      // Campos de orden usados: escalares no nulos (startAt, id, createdAt…).
      const cmp = (an as string | number | boolean) < (bn as string | number | boolean) ? -1 : 1;
      return dir === 'desc' ? -cmp : cmp;
    }
  }
  return 0;
}

/**
 * SCRUM-96: `include: { user: { select } }` proyecta solo los campos en `true`
 * (como Prisma), para que los tests unit detecten si el service lee el email.
 */
function projectUser(user: StoredUser, include: boolean | object): StoredUser {
  const select = typeof include === 'object' ? (include as { select?: Record<string, boolean> }).select : undefined;
  if (!select) {
    return { ...user };
  }
  const out: Record<string, unknown> = {};
  for (const [field, enabled] of Object.entries(select)) {
    if (enabled) {
      out[field] = (user as unknown as Record<string, unknown>)[field];
    }
  }
  return out as unknown as StoredUser;
}

/** Proyección `select` de match sobre campos escalares (copias). */
function selectMatchFields(match: StoredMatch, select: Record<string, boolean>): Partial<StoredMatch> {
  const out: Record<string, unknown> = {};
  for (const [field, enabled] of Object.entries(select)) {
    if (!enabled) continue;
    if (!(field in match)) {
      throw new Error(`prismaMock: select de match no soportado: ${field}`);
    }
    out[field] = match[field as keyof StoredMatch];
  }
  return out as Partial<StoredMatch>;
}

function findMatchTeams(matchId: string): StoredMatchTeam[] {
  return [...matchTeamsById.values()].filter((mt) => mt.matchId === matchId);
}

/** Adjunta venue/teams según el include (copias, sin aliasear el store). */
function attachMatchIncludes(
  match: StoredMatch,
  include: MatchIncludeArgs | undefined,
): StoredMatch & MatchIncludes {
  const out: StoredMatch & MatchIncludes = { ...match };
  if (include?.venue) {
    const venue = venuesById.get(match.venueId);
    // SCRUM-123: `venue: { include: { comuna: true } }` → reusa los includes de venue.
    const venueInclude =
      typeof include.venue === 'object' ? (include.venue as { include?: VenueIncludeArgs }).include : undefined;
    out.venue = venue ? venueOut(venue, venueInclude) : null;
  }
  if (include?.teams) {
    out.teams = findMatchTeams(match.id).map((mt) => {
      const team = teamsById.get(mt.teamId);
      return { ...mt, team: team ? { ...team } : null };
    });
  }
  return out;
}

/**
 * `where` de los joins de comunas (SCRUM-45): SOLO `{ [owner]: valor | { in } }`,
 * que es lo que usan los servicios. Sin where, otra clave o where vacío → lanza.
 */
function comunaLinkFilter<T>(
  where: Record<string, unknown> | undefined,
  owner: keyof T & string,
  model: string,
): (link: T) => boolean {
  const keys = Object.keys(where ?? {});
  if (keys.length !== 1 || keys[0] !== owner) {
    throw new Error(`prismaMock: ${model} where no soportado: ${JSON.stringify(where)}`);
  }
  const cond = (where as Record<string, unknown>)[owner];
  return (link) => matchScalar(link[owner], cond);
}

function withComuna<T extends { comunaId: string }>(
  link: T,
  include: { comuna?: boolean } | undefined,
): T & { comuna?: StoredComuna | null } {
  const out: T & { comuna?: StoredComuna | null } = { ...link };
  if (include?.comuna) {
    const comuna = comunasById.get(link.comunaId);
    out.comuna = comuna ? { ...comuna } : null;
  }
  return out;
}

/**
 * createMany de un join de comunas: valida TODO el lote antes de escribir
 * (PK compuesta → P2002; FK a comuna y al dueño → P2003), como el INSERT
 * multi-fila de Postgres, que es atómico.
 */
function createComunaLinks<T extends { comunaId: string }>(
  store: Map<string, T>,
  data: T[],
  ownerOf: (link: T) => string,
  ownerExists: (id: string) => boolean,
  ownerField: string,
  model: string,
): { count: number } {
  const keys = new Set<string>();
  for (const link of data) {
    const key = `${ownerOf(link)}\u0000${link.comunaId}`;
    if (store.has(key) || keys.has(key)) {
      throw uniqueConstraintError(`${ownerField},comunaId`);
    }
    if (!comunasById.has(link.comunaId)) {
      throw foreignKeyError(`${model}_comunaId_fkey (index)`);
    }
    if (!ownerExists(ownerOf(link))) {
      throw foreignKeyError(`${model}_${ownerField}_fkey (index)`);
    }
    keys.add(key);
  }
  for (const link of data) {
    store.set(`${ownerOf(link)}\u0000${link.comunaId}`, { ...link });
  }
  return { count: data.length };
}

function deleteComunaLinks<T>(
  store: Map<string, T>,
  where: Record<string, unknown>,
  owner: keyof T & string,
  model: string,
): { count: number } {
  const matches = comunaLinkFilter<T>(where, owner, model);
  let count = 0;
  for (const [key, link] of [...store.entries()]) {
    if (matches(link)) {
      store.delete(key);
      count += 1;
    }
  }
  return { count };
}

function loadComunasCatalog(): void {
  comunasById.clear();
  for (const comuna of comunasCatalog()) {
    comunasById.set(comuna.id, { ...comuna, region: 'RM' });
  }
}
loadComunasCatalog();

function storeNotification(
  data: Partial<StoredNotification> & Pick<StoredNotification, 'userId' | 'type' | 'category'>,
): StoredNotification {
  const row: StoredNotification = {
    actorId: null,
    actorCount: 1,
    teamId: null,
    matchId: null,
    postId: null,
    commentId: null,
    readAt: null,
    createdAt: FIXED_CREATED_AT,
    ...data,
    id: `mock-notification-${notifications.length + 1}`,
  };
  notifications.push(row);
  return row;
}

const prisma: MockClient = {
  user: {
    async create(args: {
      data: { email: string; passwordHash: string | null; nombre: string; googleSub?: string | null };
    }): Promise<StoredUser> {
      if (createError) {
        throw createError;
      }
      const { email, passwordHash, nombre } = args.data;
      const googleSub = args.data.googleSub ?? null;
      if (usersByEmail.has(email)) {
        throw uniqueConstraintError('email');
      }
      if (googleSub !== null && [...usersById.values()].some((u) => u.googleSub === googleSub)) {
        throw uniqueConstraintError('googleSub');
      }
      idCounter += 1;
      const user: StoredUser = {
        id: `mock-user-${idCounter}`,
        email,
        passwordHash,
        nombre,
        createdAt: FIXED_CREATED_AT,
        googleSub,
        sessionsValidAfter: null,
      };
      usersByEmail.set(email, user);
      usersById.set(user.id, user);
      return user;
    },
    async findUnique(args: { where: { email?: string; id?: string; googleSub?: string } }): Promise<StoredUser | null> {
      if (args.where.email !== undefined) {
        return usersByEmail.get(args.where.email) ?? null;
      }
      if (args.where.id !== undefined) {
        return usersById.get(args.where.id) ?? null;
      }
      if (args.where.googleSub !== undefined) {
        return [...usersById.values()].find((u) => u.googleSub === args.where.googleSub) ?? null;
      }
      return null;
    },
    async update(args: {
      where: { id: string };
      data: Partial<Pick<StoredUser, 'passwordHash' | 'googleSub' | 'sessionsValidAfter' | 'nombre'>>;
    }): Promise<StoredUser> {
      const user = usersById.get(args.where.id);
      if (!user) {
        throw Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
      }
      const nextSub = args.data.googleSub;
      if (nextSub && [...usersById.values()].some((u) => u.id !== user.id && u.googleSub === nextSub)) {
        throw uniqueConstraintError('googleSub');
      }
      Object.assign(user, args.data);
      return user;
    },
  },

  team: {
    async create(args: {
      data: { name: string; sport: string; logoUrl?: string | null; format?: string | null };
    }): Promise<StoredTeam> {
      teamCounter += 1;
      const createdAt = new Date(FIXED_CREATED_AT.getTime() + teamCounter * 1000);
      const team: StoredTeam = {
        id: `mock-team-${teamCounter}`,
        name: args.data.name,
        sport: args.data.sport,
        format: args.data.format ?? null,
        logoUrl: args.data.logoUrl ?? null,
        archived: false,
        createdAt,
        updatedAt: createdAt,
      };
      teamsById.set(team.id, team);
      return { ...team };
    },
    async findUnique(args: { where: { id: string } }): Promise<StoredTeam | null> {
      const team = teamsById.get(args.where.id);
      return team ? { ...team } : null;
    },
    async update(args: { where: { id: string }; data: Partial<StoredTeam> }): Promise<StoredTeam> {
      const team = teamsById.get(args.where.id);
      if (!team) {
        throw recordNotFoundError();
      }
      Object.assign(team, args.data);
      team.updatedAt = FIXED_UPDATED_AT;
      return { ...team };
    },
  },

  teamMember: {
    async create(args: {
      data: { teamId: string; userId: string; role?: string };
    }): Promise<StoredTeamMember> {
      const { teamId, userId } = args.data;
      if (findMember(teamId, userId)) {
        throw uniqueConstraintError('teamId_userId');
      }
      memberCounter += 1;
      const member: StoredTeamMember = {
        id: `mock-member-${memberCounter}`,
        teamId,
        userId,
        role: args.data.role ?? 'jugador',
        joinedAt: FIXED_JOINED_AT,
      };
      teamMembersById.set(member.id, member);
      return { ...member };
    },
    async findUnique(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember | null> {
      const { teamId, userId } = args.where.teamId_userId;
      const member = findMember(teamId, userId);
      return member ? { ...member } : null;
    },
    async findMany(args: {
      where?: { teamId?: string | { in: string[] }; userId?: string | { in: string[] } };
      include?: { team?: boolean | object; user?: boolean | object };
      select?: object;
      orderBy?: object;
    }): Promise<(StoredTeamMember & { team?: StoredTeam; user?: StoredUser })[]> {
      const where = args.where ?? {};
      let members = [...teamMembersById.values()];
      if (where.teamId !== undefined) {
        const teamCond = where.teamId;
        members = members.filter((m) => matchScalar(m.teamId, teamCond));
      }
      if (where.userId !== undefined) {
        const userCond = where.userId;
        members = members.filter((m) => matchScalar(m.userId, userCond));
      }
      return members.map((member) => {
        const out: StoredTeamMember & { team?: StoredTeam; user?: StoredUser } = {
          ...member,
        };
        if (args.include?.team) {
          const team = teamsById.get(member.teamId);
          if (team) {
            out.team = { ...team };
          }
        }
        if (args.include?.user) {
          const user = usersById.get(member.userId);
          if (user) {
            out.user = projectUser(user, args.include.user);
          }
        }
        return out;
      });
    },
    // SCRUM-195: capitán del equipo (notifyTeamCaptain). Otro where LANZA.
    async findFirst(args: { where: { teamId: string; role: string }; select?: object }): Promise<StoredTeamMember | null> {
      const keys = Object.keys(args.where).sort().join(',');
      if (keys !== 'role,teamId') {
        throw new Error(`prismaMock: teamMember.findFirst where no soportado: ${keys}`);
      }
      const member = [...teamMembersById.values()].find((m) => memberMatches(m, args.where));
      return member ? { ...member } : null;
    },
    async update(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
      data: { role?: string };
    }): Promise<StoredTeamMember> {
      const { teamId, userId } = args.where.teamId_userId;
      const member = findMember(teamId, userId);
      if (!member) {
        throw recordNotFoundError();
      }
      if (args.data.role !== undefined) {
        member.role = args.data.role;
      }
      return { ...member };
    },
    async updateMany(args: {
      where: { teamId: string; userId?: string; role?: string };
      data: { role?: string };
    }): Promise<{ count: number }> {
      let count = 0;
      for (const member of teamMembersById.values()) {
        if (memberMatches(member, args.where)) {
          if (args.data.role !== undefined) {
            member.role = args.data.role;
          }
          count += 1;
        }
      }
      return { count };
    },
    async delete(args: {
      where: { teamId_userId: { teamId: string; userId: string } };
    }): Promise<StoredTeamMember> {
      const { teamId, userId } = args.where.teamId_userId;
      const member = findMember(teamId, userId);
      if (!member) {
        throw recordNotFoundError();
      }
      teamMembersById.delete(member.id);
      cascadeMemberDelete(member);
      return { ...member };
    },
    async deleteMany(args: {
      where: { teamId: string; userId?: string; role?: string };
    }): Promise<{ count: number }> {
      let count = 0;
      for (const member of [...teamMembersById.values()]) {
        if (memberMatches(member, args.where)) {
          teamMembersById.delete(member.id);
          cascadeMemberDelete(member);
          count += 1;
        }
      }
      return { count };
    },
    async count(args: { where: { teamId: string } }): Promise<number> {
      let count = 0;
      for (const member of teamMembersById.values()) {
        if (member.teamId === args.where.teamId) {
          count += 1;
        }
      }
      return count;
    },
  },

  venue: {
    async create(args: {
      data: {
        name: string;
        sports: string[];
        address: string;
        city: string;
        lat?: number | null;
        lng?: number | null;
        photos?: string[];
        comunaId?: string | null;
        ownerId: string;
        pricePerHour?: number | null;
        priceFormat?: string | null;
        priceNote?: string | null;
      };
      include?: VenueIncludeArgs;
    }): Promise<VenueWithIncludes> {
      assertVenueComunaFk(args.data.comunaId);
      venueCounter += 1;
      const createdAt = new Date(FIXED_CREATED_AT.getTime() + venueCounter * 1000);
      const venue: StoredVenue = {
        id: `mock-venue-${venueCounter}`,
        name: args.data.name,
        sports: args.data.sports,
        address: args.data.address,
        city: args.data.city,
        lat: args.data.lat ?? null,
        lng: args.data.lng ?? null,
        photos: args.data.photos ?? [],
        archived: false,
        ownerId: args.data.ownerId,
        comunaId: args.data.comunaId ?? null,
        pricePerHour: args.data.pricePerHour ?? null,
        priceFormat: args.data.priceFormat ?? null,
        priceNote: args.data.priceNote ?? null,
        createdAt,
        updatedAt: createdAt,
      };
      venuesById.set(venue.id, venue);
      return venueOut(venue, args.include);
    },
    async findUnique(args: { where: { id: string }; include?: VenueIncludeArgs }): Promise<VenueWithIncludes | null> {
      const venue = venuesById.get(args.where.id);
      return venue ? venueOut(venue, args.include) : null;
    },
    async findMany(args: {
      where?: Record<string, unknown>;
      orderBy?: object;
      include?: VenueIncludeArgs;
      skip?: number;
      take?: number;
    }): Promise<VenueWithIncludes[]> {
      let venues = filterVenues(args.where);
      // El servicio solo usa orderBy { createdAt: 'desc' } (contrato congelado).
      venues.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      const skip = args.skip ?? 0;
      const take = args.take;
      if (take !== undefined) {
        venues = venues.slice(skip, skip + take);
      } else {
        venues = venues.slice(skip);
      }
      return venues.map((venue) => venueOut(venue, args.include));
    },
    async update(args: {
      where: { id: string };
      data: Partial<StoredVenue>;
      include?: VenueIncludeArgs;
    }): Promise<VenueWithIncludes> {
      const venue = venuesById.get(args.where.id);
      if (!venue) {
        throw recordNotFoundError();
      }
      assertVenueComunaFk(args.data.comunaId);
      Object.assign(venue, args.data);
      venue.updatedAt = FIXED_UPDATED_AT;
      return venueOut(venue, args.include);
    },
    /**
     * SCRUM-33: escritura condicional del PATCH. Soporta SOLO las claves que usa
     * el servicio (id, ownerId, archived); cualquier otra LANZA (fail-closed).
     */
    async updateMany(args: {
      where: { id: string; ownerId?: string; archived?: boolean; lat?: number | null; lng?: number | null };
      data: Partial<StoredVenue>;
    }): Promise<{ count: number }> {
      // SCRUM-102: lat/lng (igualdad, null = IS NULL) para la escritura condicional del par.
      const allowed = new Set(['id', 'ownerId', 'archived', 'lat', 'lng']);
      for (const key of Object.keys(args.where)) {
        if (!allowed.has(key)) {
          throw new Error(`prismaMock.venue.updateMany: filtro no soportado "${key}"`);
        }
      }
      const venue = venuesById.get(args.where.id);
      if (
        !venue ||
        (args.where.ownerId !== undefined && venue.ownerId !== args.where.ownerId) ||
        (args.where.archived !== undefined && venue.archived !== args.where.archived) ||
        (args.where.lat !== undefined && (venue.lat ?? null) !== args.where.lat) ||
        (args.where.lng !== undefined && (venue.lng ?? null) !== args.where.lng)
      ) {
        return { count: 0 };
      }
      assertVenueComunaFk(args.data.comunaId);
      Object.assign(venue, args.data);
      venue.updatedAt = FIXED_UPDATED_AT;
      return { count: 1 };
    },
    async count(args: { where?: Record<string, unknown> }): Promise<number> {
      return filterVenues(args.where).length;
    },
  },

  match: {
    async create(args: {
      data: {
        sport: string;
        venueId: string;
        startAt: Date;
        endAt: Date;
        ownerId: string;
        status?: string;
        message?: string | null;
      };
    }): Promise<StoredMatch> {
      matchCounter += 1;
      const createdAt = new Date(FIXED_CREATED_AT.getTime() + matchCounter * 1000);
      const match: StoredMatch = {
        id: `mock-match-${matchCounter}`,
        sport: args.data.sport,
        venueId: args.data.venueId,
        startAt: args.data.startAt,
        endAt: args.data.endAt,
        status: args.data.status ?? 'propuesto',
        ownerId: args.data.ownerId,
        createdAt,
        updatedAt: createdAt,
        cancelledAt: null,
        cancelledById: null,
        lateCancellation: false,
        closureStatus: null,
        resultHome: null,
        resultAway: null,
        closedAt: null,
        message: args.data.message ?? null,
      };
      matchesById.set(match.id, match);
      return { ...match };
    },
    async findUnique(args: {
      where: { id: string };
      include?: MatchIncludeArgs;
    }): Promise<(StoredMatch & MatchIncludes) | null> {
      const match = matchesById.get(args.where.id);
      if (!match) {
        return null;
      }
      return attachMatchIncludes(match, args.include);
    },
    async findMany(args: {
      where?: Record<string, unknown>;
      include?: MatchIncludeArgs;
      select?: Record<string, boolean>;
      orderBy?: Record<string, 'asc' | 'desc'>[];
      skip?: number;
      take?: number;
    }): Promise<(StoredMatch & MatchIncludes)[] | Partial<StoredMatch>[]> {
      if (!args.where || Object.keys(args.where).length === 0) {
        // AC-17 (SCRUM-39): prohibido listar partidos sin filtro SQL.
        throw new Error('prismaMock: match.findMany sin where está prohibido (SCRUM-39 AC-17)');
      }
      const orderBy = args.orderBy ?? [];
      let rows = filterMatches(args.where).sort((a, b) => compareMatches(a, b, orderBy));
      const skip = args.skip ?? 0;
      rows = args.take !== undefined ? rows.slice(skip, skip + args.take) : rows.slice(skip);
      if (args.select) {
        const select = args.select;
        return rows.map((match) => selectMatchFields(match, select));
      }
      return rows.map((match) => attachMatchIncludes(match, args.include));
    },
    async findFirst(args: {
      where: Record<string, unknown>;
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredMatch> | null> {
      if (!args.where || Object.keys(args.where).length === 0) {
        throw new Error('prismaMock: match.findFirst sin where está prohibido');
      }
      const [first] = filterMatches(args.where);
      if (!first) {
        return null;
      }
      return args.select ? selectMatchFields(first, args.select) : { ...first };
    },
    async count(args: { where?: Record<string, unknown> }): Promise<number> {
      return filterMatches(args.where).length;
    },
    async update(args: { where: { id: string }; data: Partial<StoredMatch> }): Promise<StoredMatch> {
      const match = matchesById.get(args.where.id);
      if (!match) {
        throw recordNotFoundError();
      }
      Object.assign(match, args.data);
      match.updatedAt = FIXED_UPDATED_AT;
      return { ...match };
    },
    async updateMany(args: {
      where: Record<string, unknown>;
      data: Partial<StoredMatch>;
    }): Promise<{ count: number }> {
      // Síncrono dentro de la llamada: emula la atomicidad del UPDATE ... WHERE.
      const targets = filterMatches(args.where);
      for (const match of targets) {
        Object.assign(match, args.data);
        match.updatedAt = FIXED_UPDATED_AT;
      }
      return { count: targets.length };
    },
  },

  matchTeam: {
    async create(args: { data: { matchId: string; teamId: string; side?: string | null } }): Promise<StoredMatchTeam> {
      const { matchId, teamId } = args.data;
      const key = `${matchId}\u0000${teamId}`;
      if (matchTeamsById.has(key)) {
        // PK compuesta @@id([matchId, teamId]) de match_teams.
        throw uniqueConstraintError('matchId_teamId');
      }
      const link: StoredMatchTeam = { matchId, teamId, side: args.data.side ?? null };
      matchTeamsById.set(key, link);
      return { ...link };
    },
    async deleteMany(args: { where: { matchId: string } }): Promise<{ count: number }> {
      let count = 0;
      for (const [key, link] of matchTeamsById.entries()) {
        if (link.matchId === args.where.matchId) {
          matchTeamsById.delete(key);
          count += 1;
        }
      }
      return { count };
    },
  },

  matchResultReport: {
    async findMany(args: {
      where: { matchId: string | { in: string[] } };
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredResultReport>[]> {
      const unsupported = Object.keys(args.where ?? {}).filter((key) => key !== 'matchId');
      const wanted = args.where?.matchId;
      // SCRUM-199: `{ in: [...] }` para el `closure` del listado (una consulta por página).
      const ids =
        typeof wanted === 'string'
          ? [wanted]
          : wanted !== null && typeof wanted === 'object' && Array.isArray(wanted.in)
            ? wanted.in
            : null;
      if (unsupported.length > 0 || ids === null) {
        throw new Error(`prismaMock: matchResultReport.findMany solo soporta where { matchId | matchId: { in } }`);
      }
      return [...resultReportsByKey.values()]
        .filter((report) => ids.includes(report.matchId))
        .map((report) => selectReportFields(report, args.select));
    },
    /** SCRUM-199: reportes de un partido (detectar "en disputa" al adjuntarlo a una publicación). */
    async count(args: { where: { matchId: string } }): Promise<number> {
      const unsupported = Object.keys(args.where ?? {}).filter((key) => key !== 'matchId');
      if (unsupported.length > 0 || typeof args.where?.matchId !== 'string') {
        throw new Error(`prismaMock: matchResultReport.count solo soporta where { matchId }`);
      }
      return [...resultReportsByKey.values()].filter((report) => report.matchId === args.where.matchId).length;
    },
    async findUnique(args: {
      where: { matchId_teamId: { matchId: string; teamId: string } };
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredResultReport> | null> {
      const { matchId, teamId } = args.where.matchId_teamId;
      const report = resultReportsByKey.get(reportKey(matchId, teamId));
      return report ? selectReportFields(report, args.select) : null;
    },
    async upsert(args: {
      where: { matchId_teamId: { matchId: string; teamId: string } };
      create: ResultReportData & { matchId: string; teamId: string };
      update: ResultReportData;
      select?: Record<string, boolean>;
    }): Promise<Partial<StoredResultReport>> {
      const { matchId, teamId } = args.where.matchId_teamId;
      const key = reportKey(matchId, teamId);
      const existing = resultReportsByKey.get(key);
      if (existing) {
        Object.assign(existing, args.update);
        existing.updatedAt = FIXED_UPDATED_AT;
        return selectReportFields(existing, args.select);
      }
      if (!matchTeamsById.has(key)) {
        // FK compuesta a match_teams: el equipo debe ser uno de los del partido.
        throw foreignKeyError('matchId_teamId');
      }
      const report: StoredResultReport = { ...args.create, createdAt: FIXED_CREATED_AT, updatedAt: FIXED_CREATED_AT };
      resultReportsByKey.set(key, report);
      return selectReportFields(report, args.select);
    },
  },

  comuna: {
    async findMany(args?: { where?: Record<string, unknown>; select?: object }): Promise<StoredComuna[]> {
      const where = args?.where ?? {};
      const unsupported = Object.keys(where).filter((key) => key !== 'id');
      if (unsupported.length > 0) {
        throw new Error(`prismaMock: comuna where no soportado: ${unsupported.join(',')}`);
      }
      return [...comunasById.values()]
        .filter((comuna) => where.id === undefined || matchScalar(comuna.id, where.id))
        .map((comuna) => ({ ...comuna }));
    },
  },

  userComuna: {
    async findMany(args: {
      where: Record<string, unknown>;
      include?: { comuna?: boolean };
    }): Promise<(StoredUserComuna & { comuna?: StoredComuna | null })[]> {
      const matches = comunaLinkFilter<StoredUserComuna>(args.where, 'userId', 'userComuna');
      return [...userComunasByKey.values()].filter(matches).map((link) => withComuna(link, args.include));
    },
    async createMany(args: { data: StoredUserComuna[] }): Promise<{ count: number }> {
      return createComunaLinks(
        userComunasByKey,
        args.data,
        (link) => link.userId,
        (id) => usersById.has(id),
        'userId',
        'user_comunas',
      );
    },
    async deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> {
      return deleteComunaLinks(
        userComunasByKey,
        args.where,
        'userId',
        'userComuna',
      );
    },
    count: spyOnlyMethod('userComuna.count'),
  },

  teamComuna: {
    async findMany(args: {
      where: Record<string, unknown>;
      include?: { comuna?: boolean };
    }): Promise<(StoredTeamComuna & { comuna?: StoredComuna | null })[]> {
      const matches = comunaLinkFilter<StoredTeamComuna>(args.where, 'teamId', 'teamComuna');
      return [...teamComunasByKey.values()].filter(matches).map((link) => withComuna(link, args.include));
    },
    async createMany(args: { data: StoredTeamComuna[] }): Promise<{ count: number }> {
      return createComunaLinks(
        teamComunasByKey,
        args.data,
        (link) => link.teamId,
        (id) => teamsById.has(id),
        'teamId',
        'team_comunas',
      );
    },
    async deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }> {
      return deleteComunaLinks(
        teamComunasByKey,
        args.where,
        'teamId',
        'teamComuna',
      );
    },
  },

  teamInviteLink: teamInviteLinkDelegate,

  matchCallup: matchCallupDelegate,
  matchAttendance: matchAttendanceDelegate,
  post: spyOnlyDelegate('post'),
  postComment: spyOnlyDelegate('postComment'),
  postCheer: spyOnlyDelegate('postCheer'),
  notification: {
    ...spyOnlyDelegate('notification'),
    groupBy: spyOnlyMethod('notification.groupBy'),
    updateMany: spyOnlyMethod('notification.updateMany'),
    update: spyOnlyMethod('notification.update'),
    async create(args): Promise<StoredNotification> {
      return { ...storeNotification(args.data) };
    },
    // SCRUM-226: el mismo evento para varios destinatarios (notifyMany).
    async createMany(args): Promise<{ count: number }> {
      args.data.forEach((data) => storeNotification(data));
      return { count: args.data.length };
    },
  },

  async $disconnect(): Promise<void> {},

  async $transaction<T>(fn: (tx: MockClient) => Promise<T>, options?: object): Promise<T> {
    transactionOptions.push(options);
    return fn(prisma);
  },

  async $queryRaw<T = unknown>(query: RawQuery): Promise<T> {
    return emulateRawLock(query) as T;
  },

  // SCRUM-43 (review): solo el `SET LOCAL lock_timeout` de setLockTimeout; cualquier otra SQL lanza.
  async $executeRawUnsafe(sql: string): Promise<number> {
    if (sql !== SET_LOCK_TIMEOUT_SQL) {
      throw new Error(`prismaMock: $executeRawUnsafe no soportado: ${sql}`);
    }
    lockTimeoutSets += 1;
    return 0;
  },
};

/**
 * Emula los SELECT … FOR SHARE/UPDATE de src/utils/dbLocks.ts (el mock es
 * single-thread: el lock en sí no hace nada, solo se devuelven las filas).
 */
function emulateRawLock(query: RawQuery): unknown[] {
  const sql = query.text;
  if (/FROM "Team" WHERE "id" IN \(.*\) ORDER BY "id" FOR SHARE$/.test(sql)) {
    rawLockLog.push('team:share');
    return (query.values as string[])
      .map((id) => teamsById.get(id))
      .filter((team): team is StoredTeam => team !== undefined)
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((team) => ({ id: team.id, archived: team.archived }));
  }
  if (/FROM "Team" WHERE "id" = \$1 FOR UPDATE$/.test(sql)) {
    rawLockLog.push('team:update');
    const team = teamsById.get(query.values[0] as string);
    return team ? [{ id: team.id, archived: team.archived }] : [];
  }
  if (/FROM "Team" WHERE "id" = \$1 FOR NO KEY UPDATE$/.test(sql)) {
    rawLockLog.push('team:nokeyupdate');
    const team = teamsById.get(query.values[0] as string);
    return team ? [{ id: team.id, archived: team.archived }] : [];
  }
  if (/FROM "TeamMember" WHERE "teamId" = \$1 AND "userId" = \$2 FOR SHARE$/.test(sql)) {
    rawLockLog.push('member:share');
    const member = findMember(query.values[0] as string, query.values[1] as string);
    return member ? [{ role: member.role }] : [];
  }
  if (/FROM "users" WHERE "id" = \$1 FOR NO KEY UPDATE$/.test(sql)) {
    rawLockLog.push('user:update');
    const user = usersById.get(query.values[0] as string);
    return user ? [{ id: user.id }] : [];
  }
  if (/FROM "matches" m JOIN "match_teams" mt .* FOR UPDATE OF m$/.test(sql)) {
    rawLockLog.push('matches:update');
    const teamId = query.values[0] as string;
    return [...matchesById.values()]
      .filter((m) => m.status === 'propuesto' && findMatchTeams(m.id).some((link) => link.teamId === teamId))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((m) => ({ id: m.id }));
  }
  if (/FROM "posts" WHERE "id" = \$1 FOR NO KEY UPDATE$/.test(sql)) {
    // SCRUM-195: el mock no guarda publicaciones → sin fila (no hay notificación agrupada).
    rawLockLog.push('post:update');
    return [];
  }
  if (/FROM "matches" WHERE "id" = \$1 FOR NO KEY UPDATE$/.test(sql)) {
    rawLockLog.push('match:result');
    const match = matchesById.get(query.values[0] as string);
    return match ? [{ id: match.id, status: match.status, closureStatus: match.closureStatus }] : [];
  }
  if (/FROM "matches" WHERE "id" = \$1 FOR SHARE$/.test(sql)) {
    // SCRUM-226: lock compartido del partido (guardar / responder la convocatoria).
    rawLockLog.push('match:share');
    const match = matchesById.get(query.values[0] as string);
    return match ? [{ id: match.id, status: match.status, closureStatus: match.closureStatus }] : [];
  }
  throw new Error(`prismaMock: $queryRaw no soportado: ${sql}`);
}

export { prisma };

export function __resetMockPrisma(): void {
  usersByEmail.clear();
  usersById.clear();
  teamsById.clear();
  teamMembersById.clear();
  venuesById.clear();
  matchesById.clear();
  matchTeamsById.clear();
  resultReportsByKey.clear();
  userComunasByKey.clear();
  teamComunasByKey.clear();
  inviteLinks.length = 0;
  callups.length = 0;
  attendance.length = 0;
  notifications.length = 0;
  loadComunasCatalog();
  idCounter = 0;
  teamCounter = 0;
  memberCounter = 0;
  venueCounter = 0;
  matchCounter = 0;
  createError = null;
  rawLockLog.length = 0;
  lockTimeoutSets = 0;
  transactionOptions.length = 0;
}

/** Cantidad de `SET LOCAL lock_timeout` ejecutados (uno por transacción). */
export function __lockTimeoutSets(): number {
  return lockTimeoutSets;
}

/** Locks emulados por `$queryRaw`, en orden de llamada (SCRUM-43). */
export function __rawLockLog(): string[] {
  return [...rawLockLog];
}

/** Opciones recibidas por cada `$transaction` (SCRUM-43: maxWait/timeout). */
export function __transactionOptions(): (object | undefined)[] {
  return [...transactionOptions];
}

export function __storedUsers(): StoredUser[] {
  return [...usersById.values()];
}

export function __storedUserByEmail(email: string): StoredUser | undefined {
  return usersByEmail.get(email);
}

/** SCRUM-195: notificaciones creadas con `notification.create` (copias). */
export function __storedNotifications(): StoredNotification[] {
  return notifications.map((n) => ({ ...n }));
}

export function __storedTeams(): StoredTeam[] {
  return [...teamsById.values()];
}

export function __storedTeamById(id: string): StoredTeam | undefined {
  return teamsById.get(id);
}

export function __storedTeamMembers(): StoredTeamMember[] {
  return [...teamMembersById.values()];
}

export function __storedVenues(): StoredVenue[] {
  return [...venuesById.values()];
}

export function __storedVenueById(id: string): StoredVenue | undefined {
  const venue = venuesById.get(id);
  return venue ? { ...venue } : undefined;
}

export function __storedMatches(): StoredMatch[] {
  return [...matchesById.values()];
}

export function __storedMatchById(id: string): StoredMatch | undefined {
  const match = matchesById.get(id);
  return match ? { ...match } : undefined;
}

export function __storedMatchTeams(): StoredMatchTeam[] {
  return [...matchTeamsById.values()];
}

export function __storedComunas(): StoredComuna[] {
  return [...comunasById.values()].map((comuna) => ({ ...comuna }));
}

export function __storedUserComunas(): StoredUserComuna[] {
  return [...userComunasByKey.values()].map((link) => ({ ...link }));
}

export function __storedTeamComunas(): StoredTeamComuna[] {
  return [...teamComunasByKey.values()].map((link) => ({ ...link }));
}

/** Siembra comunas de un usuario directamente (con chequeo de PK/FK). */
export async function __seedUserComunas(userId: string, comunaIds: string[]): Promise<void> {
  await prisma.userComuna.createMany({ data: comunaIds.map((comunaId) => ({ userId, comunaId })) });
}

/** Siembra comunas de un equipo directamente (con chequeo de PK/FK). */
export async function __seedTeamComunas(teamId: string, comunaIds: string[]): Promise<void> {
  await prisma.teamComuna.createMany({ data: comunaIds.map((comunaId) => ({ teamId, comunaId })) });
}

/** Siembra un usuario registrado directamente en el store (sin bcrypt). */
export async function __seedUser(input: { email: string; nombre: string }): Promise<StoredUser> {
  return prisma.user.create({
    data: { email: input.email.toLowerCase(), passwordHash: 'mock-password-hash', nombre: input.nombre },
  });
}

/** Siembra un equipo directamente en el store (bypassa la validación de app). */
export function __seedTeam(
  overrides: Partial<StoredTeam> & { name: string; sport: string },
): StoredTeam {
  teamCounter += 1;
  const createdAt = overrides.createdAt ?? new Date(FIXED_CREATED_AT.getTime() + teamCounter * 1000);
  const team: StoredTeam = {
    id: overrides.id ?? `mock-team-${teamCounter}`,
    name: overrides.name,
    sport: overrides.sport,
    format: overrides.format ?? null,
    logoUrl: overrides.logoUrl ?? null,
    archived: overrides.archived ?? false,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
  teamsById.set(team.id, team);
  return team;
}

/** Siembra una membresía directamente en el store (bypassa la validación de app). */
export function __seedTeamMember(input: {
  teamId: string;
  userId: string;
  role?: string;
  joinedAt?: Date;
}): StoredTeamMember {
  memberCounter += 1;
  const member: StoredTeamMember = {
    id: `mock-member-${memberCounter}`,
    teamId: input.teamId,
    userId: input.userId,
    role: input.role ?? 'jugador',
    joinedAt: input.joinedAt ?? FIXED_JOINED_AT,
  };
  teamMembersById.set(member.id, member);
  return member;
}

/** Siembra una cancha directamente en el store (bypassa la validación de app). */
export function __seedVenue(overrides: {
  id?: string;
  name: string;
  sports?: string[];
  address?: string;
  city?: string;
  lat?: number | null;
  lng?: number | null;
  photos?: string[];
  archived?: boolean;
  ownerId: string;
  comunaId?: string | null;
  pricePerHour?: number | null;
  priceFormat?: string | null;
  priceNote?: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}): StoredVenue {
  assertVenueComunaFk(overrides.comunaId);
  venueCounter += 1;
  const createdAt = overrides.createdAt ?? new Date(FIXED_CREATED_AT.getTime() + venueCounter * 1000);
  const venue: StoredVenue = {
    id: overrides.id ?? `mock-venue-${venueCounter}`,
    name: overrides.name,
    sports: overrides.sports ?? ['futbol'],
    address: overrides.address ?? 'Av. Siempre Viva 742',
    city: overrides.city ?? 'Córdoba',
    lat: overrides.lat ?? null,
    lng: overrides.lng ?? null,
    photos: overrides.photos ?? [],
    archived: overrides.archived ?? false,
    ownerId: overrides.ownerId,
    comunaId: overrides.comunaId ?? null,
    pricePerHour: overrides.pricePerHour ?? null,
    priceFormat: overrides.priceFormat ?? null,
    priceNote: overrides.priceNote ?? null,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
  };
  venuesById.set(venue.id, venue);
  return venue;
}

/** Siembra un partido directamente en el store (bypassa la validación de app). */
export function __seedMatch(overrides: {
  id?: string;
  sport?: string;
  venueId: string;
  startAt?: Date;
  endAt?: Date;
  status?: string;
  ownerId: string;
  createdAt?: Date;
  updatedAt?: Date;
  cancelledAt?: Date | null;
  cancelledById?: string | null;
  lateCancellation?: boolean;
  closureStatus?: string | null;
  resultHome?: number | null;
  resultAway?: number | null;
  closedAt?: Date | null;
  message?: string | null;
}): StoredMatch {
  matchCounter += 1;
  const createdAt = overrides.createdAt ?? new Date(FIXED_CREATED_AT.getTime() + matchCounter * 1000);
  const match: StoredMatch = {
    id: overrides.id ?? `mock-match-${matchCounter}`,
    sport: overrides.sport ?? 'futbol',
    venueId: overrides.venueId,
    startAt: overrides.startAt ?? new Date('2026-11-01T18:00:00.000Z'),
    endAt: overrides.endAt ?? new Date('2026-11-01T19:00:00.000Z'),
    status: overrides.status ?? 'propuesto',
    ownerId: overrides.ownerId,
    createdAt,
    updatedAt: overrides.updatedAt ?? createdAt,
    cancelledAt: overrides.cancelledAt ?? null,
    cancelledById: overrides.cancelledById ?? null,
    lateCancellation: overrides.lateCancellation ?? false,
    closureStatus: overrides.closureStatus ?? null,
    resultHome: overrides.resultHome ?? null,
    resultAway: overrides.resultAway ?? null,
    closedAt: overrides.closedAt ?? null,
    message: overrides.message ?? null,
  };
  matchesById.set(match.id, match);
  return match;
}

/** SCRUM-197: siembra un reporte de resultado directo en el store (sin chequeo de FK). */
export function __seedResultReport(input: {
  matchId: string;
  teamId: string;
  reportedById?: string | null;
  notPlayed?: boolean;
  home?: number | null;
  away?: number | null;
}): StoredResultReport {
  const report: StoredResultReport = {
    matchId: input.matchId,
    teamId: input.teamId,
    reportedById: input.reportedById ?? null,
    notPlayed: input.notPlayed ?? false,
    home: input.home ?? null,
    away: input.away ?? null,
    createdAt: FIXED_CREATED_AT,
    updatedAt: FIXED_CREATED_AT,
  };
  resultReportsByKey.set(reportKey(report.matchId, report.teamId), report);
  return report;
}

/** SCRUM-197: filas VIVAS de match_result_reports. */
export function __storedResultReports(): StoredResultReport[] {
  return [...resultReportsByKey.values()];
}

/**
 * Siembra un enlace match_teams directamente en el store (sin chequeo de PK).
 * `side` omitido → null (partido legado de SCRUM-17).
 */
export function __seedMatchTeam(input: {
  matchId: string;
  teamId: string;
  side?: string | null;
}): StoredMatchTeam {
  const link: StoredMatchTeam = { matchId: input.matchId, teamId: input.teamId, side: input.side ?? null };
  matchTeamsById.set(`${link.matchId}\u0000${link.teamId}`, link);
  return link;
}

/** SCRUM-193: siembra un enlace de invitación directamente en el store. */
export function __seedInviteLink(
  data: Omit<StoredInviteLink, 'id' | 'revokedAt'> & { revokedAt?: Date | null },
): StoredInviteLink {
  return insertInviteLink(data);
}

export function __storedInviteLinks(): StoredInviteLink[] {
  return inviteLinks;
}

/** SCRUM-226: siembra una fila de convocatoria (con los chequeos de PK y FK del store). */
export function __seedCallup(
  data: Pick<StoredCallup, 'matchId' | 'teamId' | 'userId' | 'role'> & Partial<StoredCallup>,
): StoredCallup {
  return insertCallup(data);
}

/** SCRUM-226: filas VIVAS de match_callups. */
export function __storedCallups(): StoredCallup[] {
  return callups;
}

/** SCRUM-228: siembra una fila de asistencia (con los chequeos de PK y FK del store). */
export function __seedAttendance(
  data: Pick<StoredAttendance, 'matchId' | 'teamId' | 'userId' | 'attended'> & Partial<StoredAttendance>,
): StoredAttendance {
  return insertAttendance(data);
}

/** SCRUM-228: filas VIVAS de match_attendance. */
export function __storedAttendance(): StoredAttendance[] {
  return attendance;
}
