import request from 'supertest';
import {
  bearerFor,
  createIntegrationApp,
  describeIntegration,
  insertMatch,
  prisma,
  resetDatabase,
  seedWorld,
  statusOf,
  type IntWorld,
} from './helpers/db';

/**
 * SCRUM-42 contra PostgreSQL REAL: autoaceptación prohibida y carreras
 * "degradar capitán vs accept" y "archivar equipo vs accept". Cada carrera
 * dispara ambas operaciones con Promise.all contra la app real y exige que el
 * resultado corresponda a alguna secuencia serial.
 */
const ITERATIONS = 20;

describeIntegration('Endurecimiento de partidos (SCRUM-42, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeAll(async () => {
    await resetDatabase();
    world = await seedWorld();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  /** Restaura B: R capitán, J jugador, sin archivar. */
  async function restoreRivalTeam(): Promise<void> {
    // Primero degradar a cualquier capitán de B y después promover a R: el índice único
    // parcial de SCRUM-31 (un capitán por equipo) no admite dos capitanes ni por un instante.
    await prisma.teamMember.updateMany({
      where: { teamId: world.rivalTeamId, role: 'capitan', NOT: { userId: world.rivalCaptain.id } },
      data: { role: 'jugador' },
    });
    await prisma.teamMember.updateMany({
      where: { teamId: world.rivalTeamId, userId: world.rivalCaptain.id },
      data: { role: 'capitan' },
    });
    await prisma.team.update({ where: { id: world.rivalTeamId }, data: { archived: false } });
  }

  function accept(matchId: string): request.Test {
    return request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', bearerFor(world.rivalCaptain));
  }

  it('el owner capitán de AMBOS equipos no puede aceptar ni rechazar su propuesta (403)', async () => {
    await restoreRivalTeam();
    const matchId = await insertMatch(world);
    // U (owner, capitán de A) pasa a ser el capitán de B.
    // Degradar a R antes de crear a U como capitán (índice único de capitán, SCRUM-31).
    await prisma.teamMember.updateMany({
      where: { teamId: world.rivalTeamId, userId: world.rivalCaptain.id },
      data: { role: 'jugador' },
    });
    await prisma.teamMember.create({ data: { teamId: world.rivalTeamId, userId: world.proposer.id, role: 'capitan' } });
    try {
      for (const action of ['accept', 'reject']) {
        const res = await request(app)
          .post(`/api/matches/${matchId}/${action}`)
          .set('Authorization', bearerFor(world.proposer));
        expect(res.status).toBe(403);
      }
      const detail = await request(app).get(`/api/matches/${matchId}`).set('Authorization', bearerFor(world.proposer));
      expect(detail.body.data.viewer).toMatchObject({ isOwner: true, canAccept: false, canReject: false, canCancel: true });
      expect(Object.keys(detail.body.data.owner).sort()).toEqual(['id', 'name']);
      expect(detail.body.data.owner.id).toBe(world.proposer.id);
      expect(await statusOf(matchId)).toBe('propuesto');
    } finally {
      await prisma.teamMember.deleteMany({ where: { teamId: world.rivalTeamId, userId: world.proposer.id } });
      await restoreRivalTeam();
    }
  });

  it(`degradar capitán vs accept (${ITERATIONS} iteraciones) → serializable`, async () => {
    const outcomes = { acceptFirst: 0, demoteFirst: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      await restoreRivalTeam();
      const matchId = await insertMatch(world);
      // R transfiere la capitanía de B a J (R queda jugador) mientras acepta.
      const demote = request(app)
        .patch(`/api/teams/${world.rivalTeamId}/members/${world.rivalPlayer.id}`)
        .set('Authorization', bearerFor(world.rivalCaptain))
        .send({ role: 'capitan' });
      const [acc, dem] = await Promise.all([accept(matchId), demote]);
      const final = await statusOf(matchId);

      expect(dem.status).toBe(200);
      if (acc.status === 200) {
        // Serial accept→degradar.
        expect(acc.body.data.status).toBe('confirmado');
        expect(final).toBe('confirmado');
        outcomes.acceptFirst += 1;
      } else {
        // Serial degradar→accept: R ya no es capitán.
        expect(acc.status).toBe(403);
        expect(final).toBe('propuesto');
        outcomes.demoteFirst += 1;
      }
      const captains = await prisma.teamMember.findMany({ where: { teamId: world.rivalTeamId, role: 'capitan' } });
      expect(captains.map((c) => c.userId)).toEqual([world.rivalPlayer.id]);
    }
    console.info(`[SCRUM-42] accept→degradar: ${outcomes.acceptFirst} · degradar→accept: ${outcomes.demoteFirst}`);
  });

  it(`archivar equipo vs accept (${ITERATIONS} iteraciones) → serializable`, async () => {
    const outcomes = { acceptFirst: 0, archiveFirst: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      await restoreRivalTeam();
      // SCRUM-43: un confirmado futuro de una iteración anterior bloquearía el
      // archivado (409); se neutralizan para que cada iteración sea independiente.
      await prisma.match.updateMany({ where: { status: 'confirmado' }, data: { status: 'cancelado' } });
      const matchId = await insertMatch(world);
      // El archive es más corto que el accept: un retraso escalonado (0..24 ms)
      // explora ambos órdenes de la carrera en vez de uno solo.
      const delayMs = (i % 5) * 6;
      const archive = new Promise<void>((resolve) => setTimeout(resolve, delayMs)).then(() =>
        request(app).delete(`/api/teams/${world.rivalTeamId}`).set('Authorization', bearerFor(world.rivalCaptain)),
      );
      const [acc, arc] = await Promise.all([accept(matchId), archive]);
      const final = await statusOf(matchId);

      // SCRUM-43 (contrato nuevo): accept→archivar = confirmado futuro → el
      // archivado responde 409 y no cambia nada; archivar→accept = el
      // archivado cancela el propuesto y el accept responde 409.
      if (acc.status === 200) {
        expect(acc.body.data.status).toBe('confirmado');
        expect(arc.status).toBe(409);
        expect(final).toBe('confirmado');
        outcomes.acceptFirst += 1;
      } else {
        expect(acc.status).toBe(409);
        expect(acc.body.message).toBe('El partido ya no está pendiente de respuesta');
        expect(arc.status).toBe(204);
        expect(final).toBe('cancelado');
        outcomes.archiveFirst += 1;
      }
    }
    await restoreRivalTeam();
    console.info(`[SCRUM-42] accept→archivar: ${outcomes.acceptFirst} · archivar→accept: ${outcomes.archiveFirst}`);
  });

  it('accept sobre un partido con el equipo proponente archivado → 409 sin cambios', async () => {
    await restoreRivalTeam();
    const matchId = await insertMatch(world);
    await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: true } });
    try {
      const res = await accept(matchId);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe('Uno de los equipos está archivado');
      expect(await statusOf(matchId)).toBe('propuesto');
    } finally {
      await prisma.team.update({ where: { id: world.proposerTeamId }, data: { archived: false } });
    }
  });
});
