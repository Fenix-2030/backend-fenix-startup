import { ApiError } from '../../../src/utils/httpError';
import {
  assertInviteUsable,
  generateInviteToken,
  INVITE_EXPIRED_MESSAGE,
  INVITE_NOT_FOUND_MESSAGE,
  INVITE_REVOKED_MESSAGE,
  INVITE_TOKEN_PATTERN,
  INVITE_TTL_MS,
  inviteExpired,
  inviteExpiresAt,
  inviteNotFound,
  inviteRevoked,
  isInviteTokenShape,
  slotsLeft,
  TEAM_FULL_MESSAGE,
  TEAM_MAX_MEMBERS,
  teamFull,
} from '../../../src/modules/invites/rules';
import {
  inviteUrl,
  toInviteLinkView,
  toJoinedView,
  toNextMatchView,
} from '../../../src/modules/invites/serialization';

/** SCRUM-193 · reglas puras y serialización de la invitación por enlace. */
const NOW = new Date('2026-11-16T12:00:00.000Z');

function caught(fn: () => void): ApiError {
  try {
    fn();
  } catch (err) {
    return err as ApiError;
  }
  throw new Error('no lanzó');
}

describe('Invitación por enlace: reglas (SCRUM-193)', () => {
  it('AC-7: el token sale de 32 bytes aleatorios (256 bits) en base64url, 43 caracteres y sin repetirse', () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateInviteToken()));
    expect(tokens.size).toBe(200);
    for (const token of tokens) {
      expect(token).toMatch(INVITE_TOKEN_PATTERN);
      expect(Buffer.from(token, 'base64url')).toHaveLength(32);
    }
  });

  it('isInviteTokenShape: solo 43 caracteres base64url', () => {
    expect(isInviteTokenShape(generateInviteToken())).toBe(true);
    expect(isInviteTokenShape('a'.repeat(42))).toBe(false);
    expect(isInviteTokenShape('a'.repeat(44))).toBe(false);
    expect(isInviteTokenShape(`${'a'.repeat(42)}=`)).toBe(false);
    expect(isInviteTokenShape(`${'a'.repeat(42)}/`)).toBe(false);
    expect(isInviteTokenShape(undefined)).toBe(false);
    expect(isInviteTokenShape(['a'.repeat(43)])).toBe(false);
  });

  it('AC-3: vence a los 7 días exactos de creado', () => {
    expect(INVITE_TTL_MS).toBe(7 * 24 * 3600 * 1000);
    expect(inviteExpiresAt(NOW).toISOString()).toBe('2026-11-23T12:00:00.000Z');
  });

  it('assertInviteUsable: vigente no lanza; en expiresAt exacto ya venció (410 INVITE_EXPIRED)', () => {
    const expiresAt = inviteExpiresAt(NOW);
    expect(() => assertInviteUsable({ expiresAt, revokedAt: null }, new Date(expiresAt.getTime() - 1))).not.toThrow();
    const err = caught(() => assertInviteUsable({ expiresAt, revokedAt: null }, expiresAt));
    expect(err.status).toBe(410);
    expect(err.errors).toEqual([{ field: 'token', code: 'INVITE_EXPIRED', message: INVITE_EXPIRED_MESSAGE }]);
  });

  it('assertInviteUsable: anulado → 410 INVITE_REVOKED; anulado y vencido → INVITE_EXPIRED', () => {
    const expiresAt = inviteExpiresAt(NOW);
    const revoked = caught(() => assertInviteUsable({ expiresAt, revokedAt: NOW }, NOW));
    expect(revoked.status).toBe(410);
    expect(revoked.errors?.[0].code).toBe('INVITE_REVOKED');
    const both = caught(() => assertInviteUsable({ expiresAt, revokedAt: NOW }, new Date(expiresAt.getTime() + 1)));
    expect(both.errors?.[0].code).toBe('INVITE_EXPIRED');
  });

  it('errores del contrato: status, código y mensaje (tuteo) fijados', () => {
    const cases: Array<[ApiError, number, string, string]> = [
      [inviteNotFound(), 404, 'INVITE_NOT_FOUND', 'Esta invitación no existe'],
      [inviteExpired(), 410, 'INVITE_EXPIRED', 'Esta invitación venció. Pídele al capitán un enlace nuevo.'],
      [inviteRevoked(), 410, 'INVITE_REVOKED', 'El capitán anuló esta invitación. Pídele un enlace nuevo.'],
      [teamFull(), 409, 'TEAM_FULL', 'El equipo ya completó sus cupos'],
    ];
    for (const [err, status, code, message] of cases) {
      expect(err).toBeInstanceOf(ApiError);
      expect(err.status).toBe(status);
      expect(err.message).toBe(message);
      expect(err.errors).toEqual([{ field: 'token', code, message }]);
    }
    expect([INVITE_NOT_FOUND_MESSAGE, INVITE_EXPIRED_MESSAGE, INVITE_REVOKED_MESSAGE, TEAM_FULL_MESSAGE]).toHaveLength(4);
  });

  it('slotsLeft: límite global de 40; null sigue disponible para equipos sin tope explícito', () => {
    expect(TEAM_MAX_MEMBERS).toBe(40);
    expect(slotsLeft(TEAM_MAX_MEMBERS, 2)).toBe(38);
    expect(slotsLeft(TEAM_MAX_MEMBERS, 40)).toBe(0);
    expect(slotsLeft(null, 30)).toBeNull();
    expect(slotsLeft(5, 3)).toBe(2);
    expect(slotsLeft(5, 5)).toBe(0);
    expect(slotsLeft(5, 9)).toBe(0);
  });
});

describe('Invitación por enlace: serialización (SCRUM-193)', () => {
  it('inviteUrl: <origen>/i/<token>, tolera barra final', () => {
    expect(inviteUrl('https://app.fenix.cl', 'tok')).toBe('https://app.fenix.cl/i/tok');
    expect(inviteUrl('https://app.fenix.cl//', 'tok')).toBe('https://app.fenix.cl/i/tok');
  });

  it('toInviteLinkView: shape EXACTO del contrato', () => {
    const row = { token: 't', expiresAt: inviteExpiresAt(NOW), createdAt: NOW, id: 'x', teamId: 'y', createdById: 'z' };
    expect(toInviteLinkView(row, 'http://localhost:5173', null)).toEqual({
      token: 't',
      url: 'http://localhost:5173/i/t',
      expiresAt: '2026-11-23T12:00:00.000Z',
      slotsLeft: null,
      createdAt: '2026-11-16T12:00:00.000Z',
    });
  });

  it('toJoinedView: solo userId, name y joinedAt (sin correo aunque la fila lo traiga)', () => {
    const row = { userId: 'u1', joinedAt: NOW, user: { nombre: 'Ana', email: 'ana@x.cl' } };
    expect(toJoinedView(row)).toEqual({ userId: 'u1', name: 'Ana', joinedAt: '2026-11-16T12:00:00.000Z' });
  });

  it('toNextMatchView: rival = el otro equipo; null sin partido o sin rival', () => {
    const match = {
      startAt: NOW,
      venue: { name: 'Cancha 1' },
      teams: [
        { teamId: 'mine', team: { name: 'Míos' } },
        { teamId: 'other', team: { name: 'Rivales FC' } },
      ],
    };
    expect(toNextMatchView(match, 'mine')).toEqual({
      rivalName: 'Rivales FC',
      startAt: '2026-11-16T12:00:00.000Z',
      venueName: 'Cancha 1',
    });
    expect(toNextMatchView(null, 'mine')).toBeNull();
    expect(toNextMatchView({ ...match, teams: [match.teams[0]] }, 'mine')).toBeNull();
  });
});
