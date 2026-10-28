import { prisma, __resetMockPrisma, __seedMatch, __seedVenue } from '../../helpers/prismaMock';

/**
 * AC-11 (nivel mock): la PK compuesta @@id([matchId, teamId]) de match_teams
 * rechaza el mismo equipo 2 veces en el mismo partido con P2002. En Postgres
 * real lo garantiza la migración add_matches (PK compuesta); SCRUM-39 lo
 * verifica también contra Postgres en tests/integration.
 */
describe('PK compuesta de match_teams (SCRUM-17, AC-11)', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('AC-11: crear el mismo (matchId, teamId) dos veces lanza P2002', async () => {
    const venue = __seedVenue({ name: 'Cancha', ownerId: 'user-1' });
    const match = __seedMatch({ venueId: venue.id, ownerId: 'user-1' });

    const first = await prisma.matchTeam.create({ data: { matchId: match.id, teamId: 'team-1' } });
    expect(first).toEqual({ matchId: match.id, teamId: 'team-1', side: null });

    await expect(
      prisma.matchTeam.create({ data: { matchId: match.id, teamId: 'team-1' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('SCRUM-39: el enlace persiste side y el mismo equipo no entra dos veces aunque cambie el side', async () => {
    const venue = __seedVenue({ name: 'Cancha', ownerId: 'user-1' });
    const match = __seedMatch({ venueId: venue.id, ownerId: 'user-1' });

    await expect(
      prisma.matchTeam.create({ data: { matchId: match.id, teamId: 'team-1', side: 'proponente' } }),
    ).resolves.toEqual({ matchId: match.id, teamId: 'team-1', side: 'proponente' });
    await expect(
      prisma.matchTeam.create({ data: { matchId: match.id, teamId: 'team-1', side: 'rival' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('AC-11: el mismo equipo SÍ puede jugar en dos partidos distintos', async () => {
    const venue = __seedVenue({ name: 'Cancha', ownerId: 'user-1' });
    const matchA = __seedMatch({ venueId: venue.id, ownerId: 'user-1' });
    const matchB = __seedMatch({ venueId: venue.id, ownerId: 'user-1' });

    await expect(
      prisma.matchTeam.create({ data: { matchId: matchA.id, teamId: 'team-1' } }),
    ).resolves.toBeDefined();
    await expect(
      prisma.matchTeam.create({ data: { matchId: matchB.id, teamId: 'team-1' } }),
    ).resolves.toBeDefined();
  });
});
