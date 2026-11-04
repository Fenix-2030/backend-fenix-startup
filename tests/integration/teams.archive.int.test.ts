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
  type IntUser,
  type IntWorld,
} from './helpers/db';
import { TEAM_HAS_UPCOMING_MATCHES_MESSAGE } from '../../src/modules/teams/service';
import { clock } from '../../src/utils/clock';

/**
 * SCRUM-43: archivar un equipo vs sus partidos, contra PostgreSQL REAL.
 * - 409 si tiene un confirmado futuro (y no cambia nada).
 * - Si no: cancela sus propuestos (ambos lados, cualquier fecha) y archiva,
 *   en la MISMA transacción; confirmados pasados y terminales no se tocan.
 * - Carreras archive vs accept / archive vs propose con Promise.all,
 *   ITERATIONS veces sobre equipos frescos: el resultado debe ser el de ALGUNA
 *   secuencia serial de las dos operaciones.
 */
const ITERATIONS = 20;
const UPCOMING_MESSAGE = TEAM_HAS_UPCOMING_MATCHES_MESSAGE;
const FUTURE_START = '2030-01-15T18:00:00.000Z';
const FUTURE_END = '2030-01-15T19:00:00.000Z';
const PAST_START = new Date('2020-01-15T18:00:00.000Z');

describeIntegration('Archivar equipo con partidos (SCRUM-43, Postgres real)', () => {
  const app = createIntegrationApp();
  let world: IntWorld;

  beforeEach(async () => {
    await resetDatabase();
    world = await seedWorld();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await resetDatabase();
    await prisma.$disconnect();
  });

  function archive(teamId: string, captain: IntUser): request.Test {
    return request(app).delete(`/api/teams/${teamId}`).set('Authorization', bearerFor(captain));
  }

  function accept(matchId: string): request.Test {
    return request(app).post(`/api/matches/${matchId}/accept`).set('Authorization', bearerFor(world.rivalCaptain));
  }

  async function archivedOf(teamId: string): Promise<boolean | undefined> {
    const row = await prisma.team.findUnique({ where: { id: teamId }, select: { archived: true } });
    return row?.archived;
  }

  /** Equipo C (capitán `outsider`) que propone contra el equipo A de U. */
  async function seedThirdTeamProposalTo(teamId: string, status = 'propuesto', startAt?: Date): Promise<string> {
    const teamC = await prisma.team.create({ data: { name: 'C', sport: 'futbol' } });
    await prisma.teamMember.create({ data: { teamId: teamC.id, userId: world.outsider.id, role: 'capitan' } });
    const start = startAt ?? new Date(FUTURE_START);
    const match = await prisma.match.create({
      data: {
        sport: 'futbol',
        venueId: world.venueId,
        startAt: start,
        endAt: new Date(start.getTime() + 3600_000),
        status,
        ownerId: world.outsider.id,
      },
    });
    await prisma.matchTeam.createMany({
      data: [
        { matchId: match.id, teamId: teamC.id, side: 'proponente' },
        { matchId: match.id, teamId, side: 'rival' },
      ],
    });
    return match.id;
  }

  it('confirmado futuro (como proponente) → 409 y NO cambia nada (rollback)', async () => {
    const confirmed = await insertMatch(world, { status: 'confirmado' });
    const pending = await insertMatch(world);

    const res = await archive(world.proposerTeamId, world.proposer);

    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'error', message: UPCOMING_MESSAGE });
    expect(await archivedOf(world.proposerTeamId)).toBe(false);
    expect(await statusOf(confirmed)).toBe('confirmado');
    expect(await statusOf(pending)).toBe('propuesto');
  });

  it('confirmado futuro (como rival) → 409', async () => {
    await insertMatch(world, { status: 'confirmado' });

    const res = await archive(world.rivalTeamId, world.rivalCaptain);

    expect(res.status).toBe(409);
    expect(await archivedOf(world.rivalTeamId)).toBe(false);
  });

  it('cancela los propuestos enviados y recibidos (cualquier fecha) y archiva', async () => {
    const sent = await insertMatch(world);
    const sentPast = await insertMatch(world, { startAt: PAST_START });
    const received = await seedThirdTeamProposalTo(world.proposerTeamId);
    // B vs C: no involucra a A → sigue propuesto.
    const foreign = await seedThirdTeamProposalTo(world.rivalTeamId);

    const res = await archive(world.proposerTeamId, world.proposer);

    expect(res.status).toBe(204);
    expect(await archivedOf(world.proposerTeamId)).toBe(true);
    expect(await statusOf(sent)).toBe('cancelado');
    expect(await statusOf(sentPast)).toBe('cancelado');
    expect(await statusOf(received)).toBe('cancelado');
    expect(await statusOf(foreign)).toBe('propuesto');
  });

  it('confirmados pasados y terminales no se tocan; el equipo se archiva', async () => {
    const pastConfirmed = await insertMatch(world, { status: 'confirmado', startAt: PAST_START });
    const rejected = await insertMatch(world, { status: 'rechazado' });
    const cancelled = await insertMatch(world, { status: 'cancelado' });
    // SCRUM-18: otro bloque (2 h antes) para no chocar con pastConfirmed en la misma cancha.
    const receivedPastConfirmed = await seedThirdTeamProposalTo(
      world.proposerTeamId,
      'confirmado',
      new Date(PAST_START.getTime() - 2 * 3600_000),
    );

    const res = await archive(world.proposerTeamId, world.proposer);

    expect(res.status).toBe(204);
    expect(await archivedOf(world.proposerTeamId)).toBe(true);
    expect(await statusOf(pastConfirmed)).toBe('confirmado');
    expect(await statusOf(rejected)).toBe('rechazado');
    expect(await statusOf(cancelled)).toBe('cancelado');
    expect(await statusOf(receivedPastConfirmed)).toBe('confirmado');
  });

  it('tras archivar, aceptar un partido cancelado por el archivado → 409', async () => {
    const pending = await insertMatch(world);
    await archive(world.proposerTeamId, world.proposer);

    const res = await accept(pending);

    expect(res.status).toBe(409);
    expect(await statusOf(pending)).toBe('cancelado');
  });

  /**
   * El archivado es más corto que accept/propose: un retraso escalonado
   * (0..24 ms) explora ambos órdenes de la carrera en vez de uno solo.
   */
  function delayed(i: number, run: () => request.Test): Promise<request.Response> {
    const delayMs = (i % 5) * 6;
    return new Promise<void>((resolve) => setTimeout(resolve, delayMs)).then(() => run());
  }

  /**
   * Equipos frescos por iteración (un equipo archivado no se puede volver a
   * archivar): U capitán de A_i, R capitán de B_i.
   */
  async function freshPair(i: number): Promise<{ teamA: string; teamB: string }> {
    const teamA = await prisma.team.create({ data: { name: `A${i}`, sport: 'futbol' } });
    const teamB = await prisma.team.create({ data: { name: `B${i}`, sport: 'futbol' } });
    await prisma.teamMember.createMany({
      data: [
        { teamId: teamA.id, userId: world.proposer.id, role: 'capitan' },
        { teamId: teamB.id, userId: world.rivalCaptain.id, role: 'capitan' },
      ],
    });
    return { teamA: teamA.id, teamB: teamB.id };
  }

  it(`archive vs accept (${ITERATIONS} iteraciones, alternando el equipo archivado) → resultado serializable`, async () => {
    const outcomes = { acceptFirst: 0, archiveFirst: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { teamA, teamB } = await freshPair(i);
      const matchId = await insertMatch({ ...world, proposerTeamId: teamA, rivalTeamId: teamB });
      // Iteraciones pares: U archiva el equipo proponente; impares: R archiva el rival.
      const [archTeam, archCaptain] = i % 2 === 0 ? [teamA, world.proposer] : [teamB, world.rivalCaptain];

      const [arch, acc] = await Promise.all([delayed(i, () => archive(archTeam, archCaptain)), accept(matchId)]);
      const final = await statusOf(matchId);
      const archived = await archivedOf(archTeam);

      if (acc.status === 200) {
        // Serial accept→archive: confirmado futuro → archive 409, nada cambia.
        expect(acc.body.data.status).toBe('confirmado');
        expect(arch.status).toBe(409);
        expect(arch.body.message).toBe(UPCOMING_MESSAGE);
        expect(final).toBe('confirmado');
        expect(archived).toBe(false);
        outcomes.acceptFirst += 1;
      } else {
        // Serial archive→accept: propuesto cancelado + archivado; accept 409.
        expect(acc.status).toBe(409);
        expect(arch.status).toBe(204);
        expect(final).toBe('cancelado');
        expect(archived).toBe(true);
        outcomes.archiveFirst += 1;
      }
      // Invariante: NUNCA un confirmado futuro con un equipo archivado.
      expect(final === 'confirmado' && archived).toBe(false);
    }
    expect(outcomes.acceptFirst + outcomes.archiveFirst).toBe(ITERATIONS);
    console.info(`[SCRUM-43] accept→archive: ${outcomes.acceptFirst} · archive→accept: ${outcomes.archiveFirst}`);
  });

  it(`archive (rival) vs propose (${ITERATIONS} iteraciones) → nunca queda un propuesto con equipo archivado`, async () => {
    // SCRUM-93: startAt ≤ now + 365 d al proponer; FUTURE_START (2030) requiere un reloj fijo.
    jest.spyOn(clock, 'now').mockReturnValue(new Date('2029-10-20T12:00:00.000Z'));
    const outcomes = { proposeFirst: 0, archiveFirst: 0 };
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { teamA, teamB } = await freshPair(i);
      const propose = request(app)
        .post('/api/matches')
        .set('Authorization', bearerFor(world.proposer))
        .send({
          sport: 'futbol',
          venueId: world.venueId,
          startAt: FUTURE_START,
          endAt: FUTURE_END,
          proposerTeamId: teamA,
          rivalTeamId: teamB,
        });

      const [prop, arch] = await Promise.all([propose, delayed(i, () => archive(teamB, world.rivalCaptain))]);
      expect(arch.status).toBe(204);
      const matches = await prisma.match.findMany({ where: { teams: { some: { teamId: teamB } } } });

      if (prop.status === 201) {
        // Serial propose→archive: la propuesta nueva quedó cancelada por el archivado.
        expect(matches).toHaveLength(1);
        expect(matches[0]?.status).toBe('cancelado');
        outcomes.proposeFirst += 1;
      } else {
        // Serial archive→propose: el rival ya está archivado → 404, sin partido.
        expect(prop.status).toBe(404);
        expect(matches).toHaveLength(0);
        outcomes.archiveFirst += 1;
      }
    }
    expect(outcomes.proposeFirst + outcomes.archiveFirst).toBe(ITERATIONS);
    console.info(`[SCRUM-43] propose→archive: ${outcomes.proposeFirst} · archive→propose: ${outcomes.archiveFirst}`);
  });

  it('dos archivados concurrentes con propuestas cruzadas no hacen deadlock', async () => {
    for (let i = 0; i < ITERATIONS; i += 1) {
      const { teamA, teamB } = await freshPair(i);
      const pairWorld = { ...world, proposerTeamId: teamA, rivalTeamId: teamB };
      const m1 = await insertMatch(pairWorld);
      const m2 = await insertMatch(pairWorld);

      const [a, b] = await Promise.all([archive(teamA, world.proposer), archive(teamB, world.rivalCaptain)]);

      expect([a.status, b.status]).toEqual([204, 204]);
      expect(await statusOf(m1)).toBe('cancelado');
      expect(await statusOf(m2)).toBe('cancelado');
    }
  });
});
