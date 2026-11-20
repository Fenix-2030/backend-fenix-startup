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
  format: null,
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
  it('TeamSummary: { id, name, sport, format, logoUrl, memberCount, myRole, createdAt, comunas }', () => {
    expect(toTeamSummary(TEAM, 3, 'capitan', COMUNAS)).toEqual({
      id: 'team-1',
      name: 'Los Pumas',
      sport: 'futbol',
      format: null,
      logoUrl: null,
      memberCount: 3,
      myRole: 'capitan',
      createdAt: '2026-10-20T10:00:00.000Z',
      comunas: [{ id: 'nunoa', nombre: 'Ñuñoa' }],
    });
  });

  it('TeamDetail: incluye archived, members serializados y comunas (SCRUM-45)', () => {
    expect(toTeamDetail(TEAM, [MEMBER], [], { includeEmail: true })).toEqual({
      id: 'team-1',
      name: 'Los Pumas',
      sport: 'futbol',
      format: null,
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

  it('SCRUM-220: TeamSummary y TeamDetail llevan el `format` de la fila (token o null)', () => {
    const f7: TeamRow = { ...TEAM, format: 'f7' };
    expect(toTeamSummary(f7, 1, 'jugador', []).format).toBe('f7');
    expect(toTeamDetail(f7, [MEMBER], [], { includeEmail: false }).format).toBe('f7');
    expect(toTeamSummary(TEAM, 1, 'jugador', []).format).toBeNull();
    expect(toTeamDetail(TEAM, [MEMBER], [], { includeEmail: false }).format).toBeNull();
  });

  it('MemberView: serializa User.nombre como `name` (campo wire del contrato)', () => {
    expect(toMemberView(MEMBER, { includeEmail: true })).toEqual({
      userId: 'user-1',
      role: 'capitan',
      joinedAt: '2026-10-20T10:00:00.000Z',
      user: { id: 'user-1', email: 'capitan@fenix.app', name: 'Capitán Fénix' },
    });
  });

  it('miembro sin usuario (inconsistencia de datos) → 500 ApiError defensivo', () => {
    const broken: TeamMemberRow = { userId: 'x', role: 'jugador', joinedAt: new Date() };
    expect(() => toMemberView(broken, { includeEmail: false })).toThrow(ApiError);
    try {
      toMemberView(broken, { includeEmail: false });
    } catch (err) {
      expect((err as ApiError).status).toBe(500);
    }
  });

  describe('SCRUM-96: email de miembros solo para el capitán', () => {
    const PLAYER: TeamMemberRow = {
      userId: 'user-2',
      role: 'jugador',
      joinedAt: new Date('2026-10-21T10:00:00.000Z'),
      user: { id: 'user-2', email: 'jugador@fenix.app', nombre: 'Jugador Uno' },
    };

    it('includeEmail=false: la clave `email` no existe (ni null ni vacía), aunque la fila la traiga', () => {
      const view = toMemberView(PLAYER, { includeEmail: false });
      expect(view).toEqual({
        userId: 'user-2',
        role: 'jugador',
        joinedAt: '2026-10-21T10:00:00.000Z',
        user: { id: 'user-2', name: 'Jugador Uno' },
      });
      expect(Object.keys(view.user)).toEqual(['id', 'name']);
      expect(JSON.stringify(view)).not.toContain('@fenix.app');
    });

    it('includeEmail=false: fila sin email (no leída de la base) serializa igual', () => {
      const noEmail: TeamMemberRow = { ...PLAYER, user: { id: 'user-2', nombre: 'Jugador Uno' } };
      expect(toMemberView(noEmail, { includeEmail: false }).user).toEqual({ id: 'user-2', name: 'Jugador Uno' });
    });

    it('toTeamDetail con includeEmail=false: ningún miembro trae email', () => {
      const detail = toTeamDetail(TEAM, [MEMBER, PLAYER], [], { includeEmail: false });
      expect(detail.members.map((m) => m.user)).toEqual([
        { id: 'user-1', name: 'Capitán Fénix' },
        { id: 'user-2', name: 'Jugador Uno' },
      ]);
      expect(JSON.stringify(detail)).not.toContain('@fenix.app');
    });

    it('toTeamDetail con includeEmail=true: todos los miembros traen email', () => {
      const detail = toTeamDetail(TEAM, [MEMBER, PLAYER], [], { includeEmail: true });
      expect(detail.members.map((m) => m.user.email)).toEqual(['capitan@fenix.app', 'jugador@fenix.app']);
    });

    it('includeEmail=true con fila sin email (bug del service) → 500 defensivo, nunca email vacío', () => {
      const noEmail: TeamMemberRow = { ...PLAYER, user: { id: 'user-2', nombre: 'Jugador Uno' } };
      expect(() => toMemberView(noEmail, { includeEmail: true })).toThrow(ApiError);
    });
  });
});
