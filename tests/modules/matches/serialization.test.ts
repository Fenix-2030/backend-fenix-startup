import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  seedMatchScenario,
  seedUser,
  validMatchBody,
  type TestUser,
} from '../../helpers/matchesTestUtils';
import {
  toMatchDetail,
  toMatchSummary,
  toMatchTeamView,
  toMatchVenueView,
  type MatchRow,
} from '../../../src/modules/matches/serialization';
import { __resetMockPrisma } from '../../helpers/prismaMock';

const BASE_ROW: MatchRow = {
  id: 'match-1',
  sport: 'futbol',
  venueId: 'venue-1',
  startAt: new Date('2030-01-15T18:00:00.000Z'),
  endAt: new Date('2030-01-15T19:00:00.000Z'),
  status: 'propuesto',
  ownerId: 'user-1',
  createdAt: new Date('2030-01-01T12:00:00.000Z'),
  updatedAt: new Date('2030-01-02T12:00:00.000Z'),
  venue: { id: 'venue-1', name: 'Cancha Central', address: 'Av. Uno 123', city: 'Córdoba' },
  teams: [{ matchId: 'match-1', teamId: 'team-1', team: { id: 'team-1', name: 'Los Pumas', sport: 'futbol', logoUrl: null } }],
};

describe('Serialización exacta (SCRUM-17, AC-10)', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('AC-10: MatchSummary expone EXACTAMENTE los campos del wire-contract', () => {
    const summary = toMatchSummary(BASE_ROW);

    expect(Object.keys(summary).sort()).toEqual(
      ['createdAt', 'endAt', 'id', 'ownerId', 'sport', 'startAt', 'status', 'teams', 'venue'].sort(),
    );
    expect(summary.startAt).toBe('2030-01-15T18:00:00.000Z');
    expect(summary.endAt).toBe('2030-01-15T19:00:00.000Z');
    expect(summary.createdAt).toBe('2030-01-01T12:00:00.000Z');
    expect(summary.sport).toBe('futbol');
    expect(summary.status).toBe('propuesto');
    expect(summary.venue).toEqual({ id: 'venue-1', name: 'Cancha Central', address: 'Av. Uno 123', city: 'Córdoba' });
    expect(summary.teams).toEqual([
      { id: 'team-1', name: 'Los Pumas', sport: 'futbol', logoUrl: null },
    ]);
  });

  it('AC-10: MatchDetail expone EXACTAMENTE los campos del contrato con owner {id,email,name} (User.nombre → name)', () => {
    const detail = toMatchDetail(BASE_ROW, { id: 'user-1', email: 'capitan@fenix.app', nombre: 'Capitán Fénix' });

    expect(Object.keys(detail).sort()).toEqual(
      ['createdAt', 'endAt', 'id', 'owner', 'ownerId', 'sport', 'startAt', 'status', 'teams', 'updatedAt', 'venue'].sort(),
    );
    expect(detail.ownerId).toBe('user-1');
    expect(detail.owner).toEqual({ id: 'user-1', email: 'capitan@fenix.app', name: 'Capitán Fénix' });
    expect(detail.updatedAt).toBe('2030-01-02T12:00:00.000Z');
  });

  it('AC-10: la respuesta de API 201 NO expone passwordHash ni datos de usuarios ajenos', async () => {
    const app = createTestApp();
    const user: TestUser = await seedUser('capitan@fenix.app', 'Capitán Fénix');
    const scenario = seedMatchScenario(user);

    const created = await createMatchViaApi(app, user, validMatchBody(scenario, [scenario.teamId]));
    const res = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(user));

    expect(res.status).toBe(200);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('passwordHash');
    expect(raw).not.toContain('mock-password-hash');
    expect(res.body.data.owner).toEqual({ id: user.id, email: user.email, name: user.nombre });
  });

  it('AC-10: logoUrl null se serializa como null (MatchTeamView)', () => {
    expect(toMatchTeamView(BASE_ROW.teams![0])).toEqual({
      id: 'team-1',
      name: 'Los Pumas',
      sport: 'futbol',
      logoUrl: null,
    });
  });

  it('AC-10: equipo sin team es inconsistencia de datos (500 defensivo)', () => {
    expect(() => toMatchTeamView({ matchId: 'm', teamId: 't', team: null })).toThrow(
      'Inconsistencia de datos: partido con equipo inexistente',
    );
  });

  it('AC-10: partido sin cancha es inconsistencia de datos (500 defensivo)', () => {
    expect(() => toMatchVenueView(null)).toThrow('Inconsistencia de datos: partido sin cancha');
  });

  it('AC-10: partido sin owner es inconsistencia de datos (500 defensivo)', () => {
    expect(() => toMatchDetail(BASE_ROW, null)).toThrow('Inconsistencia de datos: partido sin dueño');
  });
});
