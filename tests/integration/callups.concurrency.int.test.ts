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
  statusOf,
  type IntUser,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-226 (AC9) · carreras de la convocatoria contra PostgreSQL REAL.
 * Cada carrera dispara las operaciones con Promise.all contra la app real
 * (supertest + PrismaClient real) y se repite ITERATIONS veces sobre partidos
 * frescos. Para cada combinación se exige:
 *   - ningún 5xx (ni 500 por deadlock 40P01, ni 503 por lock_timeout);
 *   - el contador de deadlocks de la base no se mueve;
 *   - el estado final corresponde a ALGUNA secuencia serial de las operaciones;
 *   - los avisos salen exactamente una vez.
 * Orden de locks bajo prueba: TeamMember → matches → match_callups, sin locks
 * de Team ni FKs a "Team" (lección de SCRUM-192).
 */
const ITERATIONS = 15;

async function deadlocksSoFar(): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<{ n: bigint }[]>(
    `SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()`,
  );
  return Number(rows[0]?.n ?? 0);
}

describeIntegration('Concurrencia de la convocatoria (SCRUM-226, AC9, Postgres real)', () => {
  let app: ReturnType<typeof createIntegrationApp>;
  let world: IntWorld;
  /** Jugadores del equipo A, además del capitán `world.proposer`. */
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
  const url = (matchId: string): string => `/api/matches/${matchId}/callup`;
  const put = (user: IntUser, matchId: string, players: { userId: string; role: string }[]): request.Test =>
    request(app).put(url(matchId)).set('Authorization', bearerFor(user)).send({ players });
  const respond = (user: IntUser, matchId: string, response: 'voy' | 'no_puedo'): request.Test =>
    request(app).post(`${url(matchId)}/response`).set('Authorization', bearerFor(user)).send({ response });
  const accept = (matchId: string): request.Test =>
    request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', bearerFor(world.rivalCaptain));
  const reject = (matchId: string): request.Test =>
    request(app).post(`/api/matches/${matchId}/reject`).set('Authorization', bearerFor(world.rivalCaptain));
  const cancel = (user: IntUser, matchId: string): request.Test =>
    request(app).delete(`/api/matches/${matchId}`).set('Authorization', bearerFor(user));
  const removeMember = (captain: IntUser, teamId: string, user: IntUser): request.Test =>
    request(app).delete(`/api/teams/${teamId}/members/${user.id}`).set('Authorization', bearerFor(captain));
  const archive = (captain: IntUser, teamId: string): request.Test =>
    request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearerFor(captain));
  const transferTo = (captain: IntUser, teamId: string, user: IntUser): request.Test =>
    request(app).patch(`/api/teams/${teamId}/members/${user.id}`).set('Authorization', bearerFor(captain)).send({ role: 'capitan' });

  const titular = (user: IntUser): { userId: string; role: string } => ({ userId: user.id, role: 'titular' });
  const banca = (user: IntUser): { userId: string; role: string } => ({ userId: user.id, role: 'banca' });

  const seedCallup = (matchId: string, teamId: string, players: { userId: string; role: string }[]): Promise<unknown> =>
    prisma.matchCallup.createMany({ data: players.map((player) => ({ matchId, teamId, ...player })) });

  async function rowsOf(matchId: string, teamId: string): Promise<{ userId: string; role: string; response: string | null }[]> {
    return prisma.matchCallup.findMany({
      where: { matchId, teamId },
      select: { userId: true, role: true, response: true },
      orderBy: { userId: 'asc' },
    });
  }

  /** Cuántos avisos de `type` recibió cada usuario por este partido. */
  async function received(matchId: string, type: string): Promise<Record<string, number>> {
    const notes = await prisma.notification.findMany({ where: { matchId, type }, select: { userId: true } });
    const out: Record<string, number> = {};
    for (const note of notes) {
      out[note.userId] = (out[note.userId] ?? 0) + 1;
    }
    return out;
  }

  const sortedIds = (users: IntUser[]): string[] => users.map((user) => user.id).sort();
  const tally = (counts: Record<string, number>, key: string | number): void => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const expectNo5xx = (...responses: request.Response[]): void => {
    for (const res of responses) {
      expect(res.status).toBeLessThan(500);
    }
  };

  it(`guardar ‖ aceptar, capitanes distintos (${ITERATIONS} iteraciones): 200 y 200; cada convocado recibe MATCH_CALLUP exactamente una vez`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world);
      if (i % 2 === 1) {
        await seedCallup(matchId, world.proposerTeamId, [titular(a1)]); // convocatoria previa, armada en propuesto
      }
      const [saved, accepted] = await Promise.all([
        put(world.proposer, matchId, [titular(world.proposer), banca(a1), titular(a2)]),
        accept(matchId),
      ]);
      expect([saved.status, accepted.status]).toEqual([200, 200]);
      expect(await statusOf(matchId)).toBe('confirmado');
      expect((await rowsOf(matchId, world.proposerTeamId)).map((row) => row.userId)).toEqual(sortedIds([world.proposer, a1, a2]));
      // Guardó antes de aceptar (avisa aceptar) o después (avisa guardar): nunca los dos, nunca ninguno.
      expect(await received(matchId, 'MATCH_CALLUP')).toEqual({ [a1.id]: 1, [a2.id]: 1 });
    }
  });

  it(`guardar ‖ aceptar, el MISMO capitán rival (${ITERATIONS} iteraciones): en fila por su membresía; su jugador recibe un solo aviso`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world);
      const [saved, accepted] = await Promise.all([
        put(world.rivalCaptain, matchId, [titular(world.rivalCaptain), banca(world.rivalPlayer)]),
        accept(matchId),
      ]);
      expect([saved.status, accepted.status]).toEqual([200, 200]);
      expect(await received(matchId, 'MATCH_CALLUP')).toEqual({ [world.rivalPlayer.id]: 1 });
    }
  });

  it(`guardar ‖ cancelar y guardar ‖ rechazar (${ITERATIONS} iteraciones c/u): guardar 200 o 409 CALLUP_CLOSED; nunca 5xx`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      // (a) propuesto: lo cancela el dueño mientras el capitán RIVAL arma la suya.
      const proposedId = await insertMatch(world);
      const [savedB, cancelledByOwner] = await Promise.all([
        put(world.rivalCaptain, proposedId, [titular(world.rivalPlayer)]),
        cancel(world.proposer, proposedId),
      ]);
      // (b) confirmado: lo cancela el capitán rival mientras el dueño arma la suya.
      const confirmedId = await insertMatch(world, { status: 'confirmado' });
      const [savedA, cancelledByRival] = await Promise.all([
        put(world.proposer, confirmedId, [titular(a1), banca(a2)]),
        cancel(world.rivalCaptain, confirmedId),
      ]);
      // (c) propuesto: el MISMO usuario guarda y cancela.
      const ownId = await insertMatch(world);
      const [savedOwn, cancelledOwn] = await Promise.all([
        put(world.proposer, ownId, [titular(a1)]),
        cancel(world.proposer, ownId),
      ]);
      // (d) propuesto: el rival rechaza mientras el dueño arma la suya.
      const rejectedId = await insertMatch(world);
      const [savedR, rejected] = await Promise.all([put(world.proposer, rejectedId, [titular(a1)]), reject(rejectedId)]);

      expect([cancelledByOwner.status, cancelledByRival.status, cancelledOwn.status, rejected.status]).toEqual([204, 204, 204, 200]);
      for (const [label, saved, matchId, teamId] of [
        ['cancelar(propuesto)', savedB, proposedId, world.rivalTeamId],
        ['cancelar(confirmado)', savedA, confirmedId, world.proposerTeamId],
        ['cancelar(mismo usuario)', savedOwn, ownId, world.proposerTeamId],
        ['rechazar', savedR, rejectedId, world.proposerTeamId],
      ] as const) {
        expect([200, 409]).toContain(saved.status);
        tally(outcomes, `${label}:${saved.status}`);
        if (saved.status === 409) {
          expect(saved.body.errors[0].code).toBe('CALLUP_CLOSED');
          expect(await rowsOf(matchId, teamId)).toEqual([]);
        }
      }
      expect([await statusOf(proposedId), await statusOf(confirmedId), await statusOf(ownId), await statusOf(rejectedId)]).toEqual([
        'cancelado',
        'cancelado',
        'cancelado',
        'rechazado',
      ]);
      // Un confirmado que se cancela después de guardar ya avisó; uno cancelado antes no avisa a nadie.
      const notified = await received(confirmedId, 'MATCH_CALLUP');
      expect(notified).toEqual(savedA.status === 200 ? { [a1.id]: 1, [a2.id]: 1 } : {});
    }
    console.info(`[SCRUM-226] guardar ‖ cancelar/rechazar: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar ‖ expulsar a un convocado (${ITERATIONS} iteraciones): guardar 200 o 422; el expulsado nunca queda convocado`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world, { status: i % 2 === 0 ? 'confirmado' : 'propuesto' });
      if (i % 3 === 0) {
        await seedCallup(matchId, world.proposerTeamId, [banca(a1)]);
      }
      const [saved, removed] = await Promise.all([
        put(world.proposer, matchId, [titular(a1), banca(a2)]),
        removeMember(world.proposer, world.proposerTeamId, a1),
      ]);
      expect(removed.status).toBe(204);
      expect([200, 422]).toContain(saved.status);
      tally(outcomes, saved.status);
      if (saved.status === 422) {
        expect(saved.body.errors[0].code).toBe('NOT_A_MEMBER');
      }
      const rows = await rowsOf(matchId, world.proposerTeamId);
      // a1 dejó el equipo: sin fila, haya ganado quien haya ganado. a2 queda si y solo si guardar entró.
      expect(rows.map((row) => row.userId)).toEqual(saved.status === 200 ? [a2.id] : []);
      expect(await prisma.matchCallup.count({ where: { userId: a1.id } })).toBe(0);
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: a1.id, role: 'jugador' } });
    }
    console.info(`[SCRUM-226] guardar ‖ expulsar: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar ‖ archivar el equipo (${ITERATIONS} iteraciones): archivar 204; guardar 200 o 409; sin deadlock con el FOR UPDATE del equipo`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      // (a) el MISMO capitán guarda y archiva su equipo (el caso del deadlock de SCRUM-192).
      const ownId = await insertMatch(world);
      const [savedOwn, archivedOwn] = await Promise.all([
        put(world.proposer, ownId, [titular(world.proposer), titular(a1), banca(a2)]),
        archive(world.proposer, world.proposerTeamId),
      ]);
      await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: false } });
      // (b) el capitán rival archiva SU equipo mientras el otro capitán guarda.
      const rivalId = await insertMatch(world);
      const [savedA, archivedRival] = await Promise.all([
        put(world.proposer, rivalId, [titular(a1)]),
        archive(world.rivalCaptain, world.rivalTeamId),
      ]);
      await prisma.team.update({ where: { id: world.rivalTeamId }, data: { archived: false } });

      expect([archivedOwn.status, archivedRival.status]).toEqual([204, 204]);
      for (const [label, saved, matchId] of [
        ['mi equipo', savedOwn, ownId],
        ['equipo rival', savedA, rivalId],
      ] as const) {
        expect([200, 409]).toContain(saved.status);
        tally(outcomes, `${label}:${saved.status}`);
        if (saved.status === 409) {
          expect(saved.body.errors[0].code).toBe('CALLUP_CLOSED');
          expect(await rowsOf(matchId, world.proposerTeamId)).toEqual([]);
        }
        // Archivar cancela las propuestas del equipo: la convocatoria queda cerrada y nadie fue avisado.
        expect(await statusOf(matchId)).toBe('cancelado');
        expect(await received(matchId, 'MATCH_CALLUP')).toEqual({});
      }
    }
    console.info(`[SCRUM-226] guardar ‖ archivar: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar ‖ transferir la capitanía (${ITERATIONS} iteraciones): guardar 200 o 403; nunca guarda quien ya no es capitán`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world, { status: 'confirmado' });
      const [saved, transferred] = await Promise.all([
        put(world.proposer, matchId, [titular(a1), banca(a2)]),
        transferTo(world.proposer, world.proposerTeamId, a1),
      ]);
      expect(transferred.status).toBe(200);
      expect([200, 403]).toContain(saved.status);
      tally(outcomes, saved.status);
      expect((await rowsOf(matchId, world.proposerTeamId)).map((row) => row.userId)).toEqual(
        saved.status === 200 ? sortedIds([a1, a2]) : [],
      );
      // Vuelta atrás (primero se degrada: el índice único admite un solo capitán).
      await prisma.teamMember.updateMany({ where: { teamId: world.proposerTeamId, userId: a1.id }, data: { role: 'jugador' } });
      await prisma.teamMember.updateMany({ where: { teamId: world.proposerTeamId, userId: world.proposer.id }, data: { role: 'capitan' } });
    }
    console.info(`[SCRUM-226] guardar ‖ transferir: ${JSON.stringify(outcomes)}`);
  });

  it(`guardar ‖ guardar, el mismo capitán (${ITERATIONS} iteraciones): queda EXACTAMENTE una de las dos listas, nunca la unión`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world, { status: 'confirmado' });
      const listA = [titular(a1), banca(world.proposer)];
      const listB = [titular(a2), titular(a1)];
      const [first, second] = await Promise.all([put(world.proposer, matchId, listA), put(world.proposer, matchId, listB)]);
      expect([first.status, second.status]).toEqual([200, 200]);
      const rows = (await rowsOf(matchId, world.proposerTeamId)).map(({ userId, role }) => `${userId}:${role}`);
      const asKeys = (list: { userId: string; role: string }[]): string[] => list.map((p) => `${p.userId}:${p.role}`).sort();
      expect([asKeys(listA), asKeys(listB)]).toContainEqual([...rows].sort());
      // a1 está en las dos: un solo aviso. a2 solo si su lista llegó a guardarse (siempre: las dos entran).
      expect(await received(matchId, 'MATCH_CALLUP')).toEqual({ [a1.id]: 1, [a2.id]: 1 });
    }
  });

  it(`responder ‖ guardar (${ITERATIONS} iteraciones): la respuesta no se pierde si el jugador sigue convocado; si sale, 200 o 403`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      // (a) el capitán cambia roles y a1 SIGUE en la lista.
      const keptId = await insertMatch(world, { status: 'confirmado' });
      await seedCallup(keptId, world.proposerTeamId, [titular(a1), banca(a2)]);
      const [answered, saved] = await Promise.all([
        respond(a1, keptId, 'no_puedo'),
        put(world.proposer, keptId, [banca(a1), titular(a2)]),
      ]);
      expect([answered.status, saved.status]).toEqual([200, 200]);
      expect(await rowsOf(keptId, world.proposerTeamId)).toEqual(
        [
          { userId: a1.id, role: 'banca', response: 'no_puedo' },
          { userId: a2.id, role: 'titular', response: null },
        ].sort((x, y) => (x.userId < y.userId ? -1 : 1)),
      );
      expect(await received(keptId, 'MATCH_CALLUP_DECLINED')).toEqual({ [world.proposer.id]: 1 });

      // (b) el capitán SACA a a1 de la lista mientras responde.
      const droppedId = await insertMatch(world, { status: 'confirmado' });
      await seedCallup(droppedId, world.proposerTeamId, [titular(a1), banca(a2)]);
      const [late, replaced] = await Promise.all([
        respond(a1, droppedId, 'no_puedo'),
        put(world.proposer, droppedId, [titular(a2)]),
      ]);
      expect(replaced.status).toBe(200);
      expect([200, 403]).toContain(late.status);
      tally(outcomes, late.status);
      if (late.status === 403) {
        expect(late.body.errors[0].code).toBe('NOT_CONVENED');
      }
      expect((await rowsOf(droppedId, world.proposerTeamId)).map((row) => row.userId)).toEqual([a2.id]);
      expect(await received(droppedId, 'MATCH_CALLUP_DECLINED')).toEqual(late.status === 200 ? { [world.proposer.id]: 1 } : {});
    }
    console.info(`[SCRUM-226] responder ‖ guardar (sale de la lista): ${JSON.stringify(outcomes)}`);
  });

  it(`responder ‖ expulsar al que responde (${ITERATIONS} iteraciones): 200, 403 o 404; su fila nunca sobrevive`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world, { status: 'confirmado' });
      await seedCallup(matchId, world.proposerTeamId, [titular(a1), banca(a2)]);
      const [answered, removed] = await Promise.all([
        respond(a1, matchId, i % 2 === 0 ? 'voy' : 'no_puedo'),
        removeMember(world.proposer, world.proposerTeamId, a1),
      ]);
      expect(removed.status).toBe(204);
      expect([200, 403, 404]).toContain(answered.status);
      tally(outcomes, answered.status);
      expect((await rowsOf(matchId, world.proposerTeamId)).map((row) => row.userId)).toEqual([a2.id]);
      await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: a1.id, role: 'jugador' } });
    }
    console.info(`[SCRUM-226] responder ‖ expulsar: ${JSON.stringify(outcomes)}`);
  });

  it(`responder ‖ aceptar, cancelar y archivar (${ITERATIONS} iteraciones c/u): responder 200 o 409; nunca 5xx`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const acceptedId = await insertMatch(world);
      await seedCallup(acceptedId, world.proposerTeamId, [titular(a1)]);
      const [whileAccept, accepted] = await Promise.all([respond(a1, acceptedId, 'no_puedo'), accept(acceptedId)]);
      expect([whileAccept.status, accepted.status]).toEqual([200, 200]);
      expect(await received(acceptedId, 'MATCH_CALLUP')).toEqual({ [a1.id]: 1 });
      expect(await received(acceptedId, 'MATCH_CALLUP_DECLINED')).toEqual({ [world.proposer.id]: 1 });
      // Un confirmado próximo impide archivar (409): se saca del medio para la carrera de más abajo.
      await prisma.match.update({ where: { id: acceptedId }, data: { status: 'cancelado' } });

      const cancelledId = await insertMatch(world, { status: 'confirmado' });
      await seedCallup(cancelledId, world.proposerTeamId, [titular(a1)]);
      const [whileCancel, cancelled] = await Promise.all([respond(a1, cancelledId, 'voy'), cancel(world.proposer, cancelledId)]);
      expect(cancelled.status).toBe(204);
      expect([200, 409]).toContain(whileCancel.status);
      tally(outcomes, `cancelar:${whileCancel.status}`);
      expect((await rowsOf(cancelledId, world.proposerTeamId))[0].response).toBe(whileCancel.status === 200 ? 'voy' : null);

      const archivedId = await insertMatch(world);
      await seedCallup(archivedId, world.proposerTeamId, [titular(a1), banca(world.proposer)]);
      const [whileArchive, captainToo, archived] = await Promise.all([
        respond(a1, archivedId, 'no_puedo'),
        respond(world.proposer, archivedId, 'voy'), // el propio capitán responde mientras archiva
        archive(world.proposer, world.proposerTeamId),
      ]);
      await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: false } });
      expect(archived.status).toBe(204);
      expect([200, 409]).toContain(whileArchive.status);
      expect([200, 409]).toContain(captainToo.status);
      tally(outcomes, `archivar:${whileArchive.status}`);
      expectNo5xx(whileAccept, whileCancel, whileArchive, captainToo);
    }
    console.info(`[SCRUM-226] responder ‖ cancelar/archivar: ${JSON.stringify(outcomes)}`);
  });

  it(`responder ‖ responder, el mismo jugador (${ITERATIONS} iteraciones): idempotente bajo carrera; un solo aviso al capitán`, async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const sameId = await insertMatch(world, { status: 'confirmado' });
      await seedCallup(sameId, world.proposerTeamId, [titular(a1)]);
      const same = await Promise.all([respond(a1, sameId, 'no_puedo'), respond(a1, sameId, 'no_puedo'), respond(a1, sameId, 'no_puedo')]);
      expect(same.map((res) => res.status)).toEqual([200, 200, 200]);
      expect(await received(sameId, 'MATCH_CALLUP_DECLINED')).toEqual({ [world.proposer.id]: 1 });

      const mixedId = await insertMatch(world, { status: 'confirmado' });
      await seedCallup(mixedId, world.proposerTeamId, [titular(a1)]);
      const mixed = await Promise.all([respond(a1, mixedId, 'voy'), respond(a1, mixedId, 'no_puedo')]);
      expect(mixed.map((res) => res.status)).toEqual([200, 200]);
      const [row] = await rowsOf(mixedId, world.proposerTeamId);
      expect(['voy', 'no_puedo']).toContain(row.response);
      // En cualquiera de los dos órdenes hubo exactamente una transición hacia "no_puedo".
      expect(await received(mixedId, 'MATCH_CALLUP_DECLINED')).toEqual({ [world.proposer.id]: 1 });
    }
  });

  it(`todo junto (${ITERATIONS} iteraciones): dos capitanes guardan, el rival acepta y los jugadores responden; sin 5xx y avisos exactos`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world);
      await seedCallup(matchId, world.proposerTeamId, [titular(a1)]);
      const [savedA, accepted, declined, savedB, rivalAnswer] = await Promise.all([
        put(world.proposer, matchId, [titular(world.proposer), banca(a1), titular(a2)]),
        accept(matchId),
        respond(a1, matchId, 'no_puedo'),
        put(world.rivalCaptain, matchId, [titular(world.rivalCaptain), banca(world.rivalPlayer)]),
        respond(world.rivalPlayer, matchId, 'voy'),
      ]);
      expect([savedA.status, accepted.status, declined.status, savedB.status]).toEqual([200, 200, 200, 200]);
      // El jugador rival pudo responder antes de que su capitán lo convocara.
      expect([200, 403]).toContain(rivalAnswer.status);
      tally(outcomes, `rival:${rivalAnswer.status}`);
      expect(await statusOf(matchId)).toBe('confirmado');
      expect(await received(matchId, 'MATCH_CALLUP')).toEqual({ [a1.id]: 1, [a2.id]: 1, [world.rivalPlayer.id]: 1 });
      expect(await received(matchId, 'MATCH_CALLUP_DECLINED')).toEqual({ [world.proposer.id]: 1 });
      expect(await rowsOf(matchId, world.proposerTeamId)).toEqual(
        [
          { userId: world.proposer.id, role: 'titular', response: null },
          { userId: a1.id, role: 'banca', response: 'no_puedo' },
          { userId: a2.id, role: 'titular', response: null },
        ].sort((x, y) => (x.userId < y.userId ? -1 : 1)),
      );
      expect((await rowsOf(matchId, world.rivalTeamId)).map((row) => row.response).filter(Boolean)).toEqual(
        rivalAnswer.status === 200 ? ['voy'] : [],
      );
    }
    console.info(`[SCRUM-226] todo junto: ${JSON.stringify(outcomes)}`);
  });

  it(`todo junto contra expulsar y archivar (${ITERATIONS} iteraciones): ninguna combinación termina en 5xx ni en deadlock`, async () => {
    const outcomes: Record<string, number> = {};
    for (let i = 0; i < ITERATIONS; i += 1) {
      freshApp();
      const matchId = await insertMatch(world);
      await seedCallup(matchId, world.proposerTeamId, [titular(a1), banca(a2)]);
      const responses = await Promise.all([
        put(world.proposer, matchId, [titular(world.proposer), banca(a1), titular(a2)]),
        respond(a1, matchId, 'no_puedo'),
        respond(a2, matchId, 'voy'),
        removeMember(world.proposer, world.proposerTeamId, a2),
        i % 2 === 0 ? archive(world.proposer, world.proposerTeamId) : cancel(world.proposer, matchId),
        accept(matchId),
        put(world.rivalCaptain, matchId, [titular(world.rivalPlayer)]),
      ]);
      responses.forEach((res, index) => tally(outcomes, `op${index}:${res.status}`));
      expectNo5xx(...responses);
      // Expulsar a a2 entra (204) salvo que el equipo ya estuviera archivado (404, sin cambios).
      const removed = responses[3];
      expect([204, 404]).toContain(removed.status);
      const stillMember = await prisma.teamMember.count({ where: { teamId: world.proposerTeamId, userId: a2.id } });
      expect(stillMember).toBe(removed.status === 204 ? 0 : 1);
      if (removed.status === 204) {
        // Expulsado: no queda convocado, haya pasado lo que haya pasado con el resto.
        expect(await prisma.matchCallup.count({ where: { userId: a2.id } })).toBe(0);
      }
      // Nadie recibe dos veces el aviso de convocatoria de un mismo partido.
      const notified = await received(matchId, 'MATCH_CALLUP');
      expect(Object.values(notified).every((count) => count === 1)).toBe(true);
      await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: false } });
      if (stillMember === 0) {
        await prisma.teamMember.create({ data: { teamId: world.proposerTeamId, userId: a2.id, role: 'jugador' } });
      }
    }
    console.info(`[SCRUM-226] todo junto contra expulsar/archivar: ${JSON.stringify(outcomes)}`);
  });
});
