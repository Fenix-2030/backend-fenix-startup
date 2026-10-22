import { ApiError } from '../../../src/utils/httpError';
import {
  toMemberView,
  toTeamDetail,
  toTeamSummary,
  type TeamMemberRow,
  type TeamRow,
} from '../../../src/modules/teams/serialization';

const TEAM: TeamRow = {
  id: 'team-1',
  name: 'Los Pumas',
  sport: 'futbol',
  logoUrl: null,
  archived: false,
  createdAt: new Date('2026-10-20T10:00:00.000Z'),
  updatedAt: new Date('2026-10-20T11:00:00.000Z'),
};

const MEMBER: TeamMemberRow = {
  userId: 'user-1',
  role: 'capitan',
  joinedAt: new Date('2026-10-20T10:00:00.000Z'),
  user: { id: 'user-1', email: 'capitan@fenix.app', nombre: 'Capitán Fénix' },
};

const COMUNAS = [{ id: 'nunoa', nombre: 'Ñuñoa' }];

describe('teams/serialization (SCRUM-15 — shapes exactos del wire-contract)', () => {
  it('TeamSummary: { id, name, sport, logoUrl, memberCount, myRole, createdAt, comunas }', () => {
    expect(toTeamSummary(TEAM, 3, 'capitan', COMUNAS)).toEqual({
      id: 'team-1',
      name: 'Los Pumas',
      sport: 'futbol',
      logoUrl: null,
      memberCount: 3,
      myRole: 'capitan',
      createdAt: '2026-10-20T10:00:00.000Z',
      comunas: [{ id: 'nunoa', nombre: 'Ñuñoa' }],
    });
  });

  it('TeamDetail: incluye archived, members serializados y comunas (SCRUM-45)', () => {
    expect(toTeamDetail(TEAM, [MEMBER], [])).toEqual({
      id: 'team-1',
      name: 'Los Pumas',
      sport: 'futbol',
      logoUrl: null,
      archived: false,
      createdAt: '2026-10-20T10:00:00.000Z',
      updatedAt: '2026-10-20T11:00:00.000Z',
      members: [
        {
          userId: 'user-1',
          role: 'capitan',
          joinedAt: '2026-10-20T10:00:00.000Z',
          user: { id: 'user-1', email: 'capitan@fenix.app', name: 'Capitán Fénix' },
        },
      ],
      comunas: [],
    });
  });

  it('MemberView: serializa User.nombre como `name` (campo wire del contrato)', () => {
    expect(toMemberView(MEMBER)).toEqual({
      userId: 'user-1',
      role: 'capitan',
      joinedAt: '2026-10-20T10:00:00.000Z',
      user: { id: 'user-1', email: 'capitan@fenix.app', name: 'Capitán Fénix' },
    });
  });

  it('miembro sin usuario (inconsistencia de datos) → 500 ApiError defensivo', () => {
    const broken: TeamMemberRow = { userId: 'x', role: 'jugador', joinedAt: new Date() };
    expect(() => toMemberView(broken)).toThrow(ApiError);
    try {
      toMemberView(broken);
    } catch (err) {
      expect((err as ApiError).status).toBe(500);
    }
  });
});
