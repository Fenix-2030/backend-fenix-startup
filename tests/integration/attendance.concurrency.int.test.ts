import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  createUser,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-228 · carreras de la asistencia contra PostgreSQL REAL. Cada carrera
 * dispara las operaciones con Promise.all contra la app real y se repite
 * ITERATIONS veces sobre partidos frescos. Se exige: ningún 5xx, el contador de
 * deadlocks de la base no se mueve y el estado final corresponde a ALGUNA
 * secuencia serial.
 * Orden de locks bajo prueba: TeamMember → matches → match_attendance, sin locks
 * de Team ni FKs a "Team".
 */
const ITERATIONS = 15;
const HOUR = 3600_000;

const PAST_SLOT_BASE_MS = Date.parse('2026-05-04T12:00:00.000Z');
let pastSlotSeq = 0;
function nextPastSlot(): Date {
  const slot = new Date(PAST_SLOT_BASE_MS + pastSlotSeq * 2 * HOUR);
  pastSlotSeq += 1;
  if (slot.getTime() + HOUR >= Date.now()) {
    throw new Error('se agotaron los bloques pasados de la suite');
  }
  return slot;
}

async function deadlocksSoFar(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`,
  );
  return Number(rows[0]?.n ?? 0);
}

describeIntegration('Concurrencia de la asistencia (SCRUM-228, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  let a1: IntUser;
  let a2: IntUser;
  let deadlocksBefore: number;

  beforeEach(async () => {
    await resetDatabase();
    app = createIntegrationApp();
    world = await seedWorld();
    a1 = await createUser('a1@int.fenix.test');
    a2 = await createUser('a2@int.fenix.test');
    await prisma.teamMember.createMany({
      data: [
        { teamId: world.proposerTeamId, userId: a1.id, role: 'jugador' },
        { teamId: world.proposerTeamId, userId: a2.id, role: 'jugador' },
      ],
    });
    deadlocksBefore = await deadlocksSoFar();
  });

  afterEach(async () => {
    expect(await deadlocksSoFar()).toBe(deadlocksBefore);
  });

  afterAll(async () => {
    await resetDatabase();
  });

  /** App nueva por iteración: el rate limit (30 escrituras/min por usuario) vive en la instancia. */
  const freshApp = (): void => {
    app = createIntegrationApp();
  };
  type Mark = { userId: string; attended: boolean };
  const put = (user: IntUser, matchId: string, players: Mark[]): request.Test =>
    request(app).put(`/api/matches/${matchId}/attendance`).set('Authorization', bearerFor(user)).send({ players });
  const get = (user: IntUser, matchId: string): request.Test =>
    request(app).get(`/api/matches/${matchId}/attendance`).set('Authorization', bearerFor(user));
  const report = (user: IntUser, matchId: string, body: object): request.Test =>
    request(app).put(`/api/matches/${matchId}/result`).set('Authorization', bearerFor(user)).send(body);
  const removeMember = (captain: IntUser, teamId: string, user: IntUser): request.Test =>
    request(app).delete(`/api/teams/${teamId}/members/${user.id}`).set('Authorization', bearerFor(captain));
  const archive = (captain: IntUser, teamId: string): request.Test =>
    request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearerFor(captain));
  const transferTo = (captain: IntUser, teamId: string, user: IntUser): request.Test =>
    request(app).patch(`/api/teams/${teamId}/members/${user.id}`).set('Authorization', bearerFor(captain)).send({ role: 'capitan' });
  const came = (user: IntUser): Mark => ({ userId: user.id, attended: true });
  const missed = (user: IntUser): Mark => ({ userId: user.id, attended: false });
  const finished = (): Promise<string> => insertMatch(world, { status: 'confirmado', startAt: nextPastSlot() });

  async function rowsOf(matchId: string, teamId = world.proposerTeamId): Promise<string[]> {
    const rows = await prisma.matchAttendance.findMany({ where: { matchId, teamId }, select: { userId: true, attended: true } });
    return rows.map((row) => `${row.userId}:${row.attended}`).sort();
  }
  const asKeys = (marks: Mark[]): string[] => marks.map((mark) => `${mark.userId}:${mark.attended}`).sort();
  const tally = (counts: Record<string, number>, key: string | number): void => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const closureOf = async (matchId: string): Promise<string | null> =>
    (await prisma.match.findUniqueOrThrow({ where: { id: matchId }, select: { closureStatus: true } })).closureStatus;

  it(`guardar ‖ guardar, el mismo capitán (${ITERATIONS} iteraciones): queda EXACTAMENTE una de las dos listas, nunca la mezcla`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await finished();
      const listA = [came(world.proposer), missed(a1)];
      const listB = [came(a1), came(a2)];
      const [first, second] = await Promise.all([put(world.proposer, matchId, listA), put(world.proposer, matchId, listB)]);
      expect([first.status, second.status]).toEqual([200, 200]);
      const rows = await rowsOf(matchId);
      expect([asKeys(listA), asKeys(listB)]).toContainEqual(rows);
      tally(outcomes, JSON.stringify(rows) === JSON.stringify(asKeys(listA)) ? 'queda A' : 'queda B');
    }
    console.info(`[SCRUM-228] guardar ‖ guardar: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar (equipo A) ‖ guardar (equipo B) del mismo partido (${ITERATIONS} iteraciones): independientes, las dos entran`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await finished();
      const [ours, theirs] = await Promise.all([
        put(world.proposer, matchId, [came(a1), missed(a2)]),
        put(world.rivalCaptain, matchId, [came(world.rivalPlayer)]),
      ]);
      expect([ours.status, theirs.status]).toEqual([200, 200]);
      expect(await rowsOf(matchId)).toEqual(asKeys([came(a1), missed(a2)]));
      expect(await rowsOf(matchId, world.rivalTeamId)).toEqual(asKeys([came(world.rivalPlayer)]));
    }
  });

  it(`guardar ‖ cerrar como "no se jugó" (${ITERATIONS} iteraciones c/u): guardar 200 o 409; después del cierre nadie la lee ni la escribe`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      // (a) cierra el capitán RIVAL (el nuestro ya había reportado "no se jugó").
      const byRival = await finished();
      expect((await report(world.proposer, byRival, { notPlayed: true })).status).toBe(200);
      const [savedA, closedByRival] = await Promise.all([
        put(world.proposer, byRival, [came(a1), missed(a2)]),
        report(world.rivalCaptain, byRival, { notPlayed: true }),
      ]);
      // (b) cierra el MISMO capitán que guarda (el rival ya había reportado).
      const byMe = await finished();
      expect((await report(world.rivalCaptain, byMe, { notPlayed: true })).status).toBe(200);
      const [savedOwn, closedByMe] = await Promise.all([
        put(world.proposer, byMe, [came(a1)]),
        report(world.proposer, byMe, { notPlayed: true }),
      ]);

      expect([closedByRival.status, closedByMe.status]).toEqual([200, 200]);
      for (const [label, saved, matchId, marks] of [
        ['cierra el rival', savedA, byRival, [came(a1), missed(a2)]],
        ['cierro yo', savedOwn, byMe, [came(a1)]],
      ] as const) {
        expect([200, 409]).toContain(saved.status);
        tally(outcomes, `${label}:${saved.status}`);
        expect(await closureOf(matchId)).toBe('no_jugado');
        if (saved.status === 409) {
          expect(saved.body.errors[0].code).toBe('ATTENDANCE_NOT_AVAILABLE');
        }
        // Guardó antes del cierre (las filas quedan, inaccesibles) o no escribió nada.
        expect(await rowsOf(matchId)).toEqual(saved.status === 200 ? asKeys([...marks]) : []);
        expect((await get(world.proposer, matchId)).status).toBe(409);
        expect((await put(world.proposer, matchId, [])).status).toBe(409);
      }
    }
    console.info(`[SCRUM-228] guardar ‖ cerrar como no jugado: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar ‖ cerrar como jugado (${ITERATIONS} iteraciones): las dos entran siempre; el partido queda cerrado y la asistencia disponible`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await finished();
      expect((await report(world.rivalCaptain, matchId, { home: 1, away: 0 })).status).toBe(200);
      const [saved, closed] = await Promise.all([
        put(world.proposer, matchId, [came(a1), missed(a2)]),
        report(world.proposer, matchId, { home: 1, away: 0 }),
      ]);
      expect([saved.status, closed.status]).toEqual([200, 200]);
      expect(await closureOf(matchId)).toBe('jugado');
      expect(await rowsOf(matchId)).toEqual(asKeys([came(a1), missed(a2)]));
      expect((await get(a1, matchId)).body.data.counts).toEqual({ attended: 1, missed: 1 });
    }
  });

  it(`guardar ‖ expulsar a un marcado (${ITERATIONS} iteraciones): guardar 200 o 422; el expulsado nunca queda marcado`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await finished();
      if (i % 3 === 0) {
        await prisma.matchAttendance.create({ data: { matchId, teamId: world.proposerTeamId, userId: a1.id, attended: false } });
      }
      if (i % 2 === 0) {
        // Con convocatoria: la lista sale de match_callups (que también pierde a a1 por CASCADE).
        await prisma.matchCallup.createMany({
          data: [a1, a2].map((user) => ({ matchId, teamId: world.proposerTeamId, userId: user.id, role: 'titular' })),
        });
      }
      const [saved, removed] = await Promise.all([
        put(world.proposer, matchId, [came(a1), missed(a2)]),
        removeMember(world.proposer, world.proposerTeamId, a1),
      ]);
      expect(removed.status).toBe(204);
      expect([200, 422]).toContain(saved.status);
      tally(outcomes, saved.status);
      if (saved.status === 422) {
        expect(saved.body.errors[0].code).toBe('NOT_IN_LIST');
      }
      expect(await rowsOf(matchId)).toEqual(saved.status === 200 ? asKeys([missed(a2)]) : []);
      expect(await prisma.matchAttendance.count({ where: { userId: a1.id } })).toBe(0);
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: a1.id, role: 'jugador' } });
    }
    console.info(`[SCRUM-228] guardar ‖ expulsar: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar ‖ transferir la capitanía (${ITERATIONS} iteraciones): guardar 200 o 403; nunca guarda quien ya no es capitán`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await finished();
      const [saved, transferred] = await Promise.all([
        put(world.proposer, matchId, [came(a1), missed(a2)]),
        transferTo(world.proposer, world.proposerTeamId, a1),
      ]);
      expect(transferred.status).toBe(200);
      expect([200, 403]).toContain(saved.status);
      tally(outcomes, saved.status);
      expect(await rowsOf(matchId)).toEqual(saved.status === 200 ? asKeys([came(a1), missed(a2)]) : []);
      await prisma.teamMember.updateMany({ where: { teamId: world.proposerTeamId, userId: a1.id }, data: { role: 'jugador' } });
      await prisma.teamMember.updateMany({ where: { teamId: world.proposerTeamId, userId: world.proposer.id }, data: { role: 'capitan' } });
    }
    console.info(`[SCRUM-228] guardar ‖ transferir: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar ‖ archivar el equipo, el mismo capitán (${ITERATIONS} iteraciones): 200 y 204; sin deadlock con el FOR UPDATE del equipo`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await finished();
      const [saved, archived] = await Promise.all([
        put(world.proposer, matchId, [came(world.proposer), came(a1), missed(a2)]),
        archive(world.proposer, world.proposerTeamId),
      ]);
      // Un equipo archivado no impide registrar la asistencia de un partido ya jugado.
      expect([saved.status, archived.status]).toEqual([200, 204]);
      expect(await rowsOf(matchId)).toEqual(asKeys([came(world.proposer), came(a1), missed(a2)]));
      await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: false } });
    }
  });

  it(`todo junto (${ITERATIONS} iteraciones): los dos capitanes guardan y reportan, y se expulsa a un jugador; sin 5xx ni deadlock`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await finished();
      const notPlayed = i % 2 === 0;
      const result = notPlayed ? { notPlayed: true } : { home: 3, away: 2 };
      const responses = await Promise.all([
        put(world.proposer, matchId, [came(world.proposer), came(a1), missed(a2)]),
        put(world.rivalCaptain, matchId, [came(world.rivalCaptain), missed(world.rivalPlayer)]),
        report(world.proposer, matchId, result),
        report(world.rivalCaptain, matchId, result),
        removeMember(world.proposer, world.proposerTeamId, a2),
        get(a1, matchId),
      ]);
      responses.forEach((res, index) => tally(outcomes, `op${index}:${res.status}`));
      for (const res of responses) {
        expect(res.status).toBeLessThan(500);
      }
      expect(responses[2].status).toBe(200);
      expect(responses[3].status).toBe(200);
      expect(responses[4].status).toBe(204);
      expect(await closureOf(matchId)).toBe(notPlayed ? 'no_jugado' : 'jugado');
      if (!notPlayed) {
        // Cerrado como jugado: las dos asistencias entran salvo que a2 ya no estuviera (422).
        expect([200, 422]).toContain(responses[0].status);
        expect(responses[1].status).toBe(200);
      }
      // a2 fue expulsado: nunca queda marcado.
      expect(await prisma.matchAttendance.count({ where: { userId: a2.id } })).toBe(0);
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: a2.id, role: 'jugador' } });
    }
    expect(await prisma.notification.count({ where: { type: { notIn: ['RESULT_PENDING', 'RESULT_CONFIRMED', 'RESULT_DISPUTED'] } } })).toBe(0);
    console.info(`[SCRUM-228] todo junto: ${JSON.stringify(outcomes)}`);
  });
});
