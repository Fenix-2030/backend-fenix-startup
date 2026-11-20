import request from 'supertest';
import { prisma } from '../../../src/config/prisma';
import { INVALID_SESSION_MESSAGE } from '../../../src/middleware/requireAuth';
import { inviteExpiresAt, generateInviteToken } from '../../../src/modules/invites/rules';
import {
  authenticatedUserId,
  INVITE_ACCEPT_RATE_LIMIT,
  INVITE_MANAGE_RATE_LIMIT,
  INVITE_VIEW_RATE_LIMIT,
  INVITES_RATE_LIMIT_MESSAGE,
} from '../../../src/modules/invites/routes';
import { InvitesService, type MemberJoinedViaInviteEvent } from '../../../src/modules/invites/service';
import { createApp } from '../../../src/app';
import { clock } from '../../../src/utils/clock';
import { TEST_JWT_SECRET } from '../../helpers/authTestUtils';
import { bearer, createTestApp, seedUser, type TestUser } from '../../helpers/teamsTestUtils';
import {
  __rawLockLog,
  __resetMockPrisma,
  __seedInviteLink,
  __seedTeam,
  __seedTeamComunas,
  __seedTeamMember,
  __storedInviteLinks,
  __storedNotifications,
  __storedTeamMembers,
  __transactionOptions,
  type StoredInviteLink,
} from '../../helpers/prismaMock';

/**
 * SCRUM-193 · capa HTTP y servicio de la invitación por enlace con Prisma
 * stubbeado (`teamInviteLink` se emula en memoria en tests/helpers/prismaMock).
 * Las garantías reales (índice único parcial, locks,
 * concurrencia, FKs) se prueban en tests/integration/invites*.int.test.ts.
 */
const NOW = new Date('2026-11-16T12:00:00.000Z');
const APP_URL = 'http://localhost:5173';

type LinkRow = StoredInviteLink;

/** Vista viva del store de enlaces del mock compartido (se vacía en `__resetMockPrisma`). */
const links = __storedInviteLinks();

function seedLink(teamId: string, overrides: Partial<LinkRow> = {}): LinkRow {
  return __seedInviteLink({
    teamId,
    token: generateInviteToken(),
    createdById: 'creator',
    createdAt: NOW,
    expiresAt: inviteExpiresAt(NOW),
    revokedAt: null,
    ...overrides,
  });
}

const captainFindFirst = jest.fn();
const matchFindFirst = jest.fn();

describe('Invitación por enlace (SCRUM-193)', () => {
  let app: ReturnType<typeof createTestApp>;
  let captain: TestUser;
  let player: TestUser;
  let outsider: TestUser;
  let teamId: string;

  beforeEach(async () => {
    __resetMockPrisma();
    jest.restoreAllMocks();
    captainFindFirst.mockReset().mockResolvedValue({ user: { nombre: 'Capi' } });
    matchFindFirst.mockReset().mockResolvedValue(null);
    Object.assign(prisma.teamMember, { findFirst: captainFindFirst });
    jest.spyOn(prisma.match, 'findFirst').mockImplementation(matchFindFirst);
    jest.spyOn(clock, 'now').mockReturnValue(NOW);
    app = createTestApp();
    captain = await seedUser('capi@fenix.app', 'Capi');
    player = await seedUser('jugador@fenix.app', 'Jugadora');
    outsider = await seedUser('nueva@fenix.app', 'Nueva');
    // Misma fila para la vista pública (nombre) y para la aceptación (capitán actual → aviso).
    captainFindFirst.mockResolvedValue({ userId: captain.id, user: { nombre: 'Capi' } });
    teamId = __seedTeam({ name: 'Los Cóndores', sport: 'futbol' }).id;
    __seedTeamMember({ teamId, userId: captain.id, role: 'capitan' });
    __seedTeamMember({ teamId, userId: player.id, role: 'jugador' });
  });

  const base = (): string => `/api/teams/${teamId}/invite-link`;

  describe('rutas del capitán: autorización sin enumeración de equipos', () => {
    const calls: Array<[string, (path: string) => request.Test]> = [
      ['GET invite-link', (path) => request(app).get(path)],
      ['POST invite-link', (path) => request(app).post(path)],
      ['POST invite-link/rotate', (path) => request(app).post(`${path}/rotate`)],
    ];

    it.each(calls)('%s: 401 sin token', async (_name, call) => {
      const res = await call(base());
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ status: 'error', message: INVALID_SESSION_MESSAGE });
    });

    it.each(calls)('%s: 404 plano para no-miembro, equipo inexistente y equipo archivado (mismo cuerpo)', async (_name, call) => {
      const archivedId = __seedTeam({ name: 'Viejo', sport: 'futbol', archived: true }).id;
      __seedTeamMember({ teamId: archivedId, userId: captain.id, role: 'capitan' });
      const notMember = await call(base()).set('Authorization', bearer(outsider));
      const missing = await call('/api/teams/no-existe/invite-link').set('Authorization', bearer(captain));
      const archived = await call(`/api/teams/${archivedId}/invite-link`).set('Authorization', bearer(captain));
      for (const res of [notMember, missing, archived]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
      }
      expect(links).toHaveLength(0);
    });

    it.each(calls)('%s: 403 para un jugador del equipo', async (_name, call) => {
      const res = await call(base()).set('Authorization', bearer(player));
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ status: 'error', message: 'Solo el capitán puede realizar esta acción' });
      expect(links).toHaveLength(0);
    });

    it.each(calls)('%s: 400 con id de equipo malformado', async (_name, call) => {
      const res = await call('/api/teams/a%20b/invite-link').set('Authorization', bearer(captain));
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ status: 'error', message: 'El id del equipo es inválido' });
    });

    it('las demás rutas de /api/teams siguen llegando a teamsRouter', async () => {
      const res = await request(app).get(`/api/teams/${teamId}`).set('Authorization', bearer(captain));
      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Los Cóndores');
    });
  });

  describe('AC-1: POST /api/teams/:teamId/invite-link', () => {
    it('crea el enlace: shape del contrato, vence en 7 días, slotsLeft null (sin tope de plantel)', async () => {
      const res = await request(app).post(base()).set('Authorization', bearer(captain));
      expect(res.status).toBe(200);
      const token = links[0].token;
      expect(res.body).toEqual({
        status: 'success',
        data: {
          token,
          url: `${APP_URL}/i/${token}`,
          expiresAt: '2026-11-23T12:00:00.000Z',
          slotsLeft: null,
          createdAt: '2026-11-16T12:00:00.000Z',
        },
      });
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(links[0]).toMatchObject({ teamId, createdById: captain.id, revokedAt: null });
    });

    it('es idempotente: devuelve el vigente sin crear otro', async () => {
      const first = await request(app).post(base()).set('Authorization', bearer(captain));
      const second = await request(app).post(base()).set('Authorization', bearer(captain));
      expect(second.status).toBe(200);
      expect(second.body.data).toEqual(first.body.data);
      expect(links).toHaveLength(1);
    });

    it('si el único enlace ya venció, lo anula y crea uno nuevo', async () => {
      const old = seedLink(teamId, { createdAt: new Date(NOW.getTime() - 8 * 86_400_000), expiresAt: new Date(NOW.getTime() - 86_400_000) });
      const res = await request(app).post(base()).set('Authorization', bearer(captain));
      expect(res.status).toBe(200);
      expect(res.body.data.token).not.toBe(old.token);
      expect(old.revokedAt).toEqual(NOW);
      expect(links.filter((row) => row.revokedAt === null)).toHaveLength(1);
    });

    it('corre en UNA transacción: lock_timeout, FOR NO KEY UPDATE del equipo y opciones explícitas', async () => {
      await request(app).post(base()).set('Authorization', bearer(captain));
      expect(__rawLockLog()).toEqual(['team:nokeyupdate']);
      expect(__transactionOptions()).toEqual([{ maxWait: 5000, timeout: 10000 }]);
    });

    it('404 si el equipo se archivó entre el pre-chequeo y el lock', async () => {
      jest.spyOn(prisma, '$queryRaw').mockResolvedValue([{ id: teamId, archived: true }] as never);
      const res = await request(app).post(base()).set('Authorization', bearer(captain));
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ status: 'error', message: 'Equipo no encontrado' });
      expect(links).toHaveLength(0);
    });

    it('403 si una transferencia me degradó entre el pre-chequeo y el lock de capitanía', async () => {
      jest.spyOn(prisma.teamMember, 'updateMany').mockResolvedValue({ count: 0 });
      const res = await request(app).post(base()).set('Authorization', bearer(captain));
      expect(res.status).toBe(403);
      expect(links).toHaveLength(0);
    });

    it(`429 en la solicitud ${INVITE_MANAGE_RATE_LIMIT + 1} del minuto (crear + rotar comparten el límite por usuario)`, async () => {
      for (let i = 0; i < INVITE_MANAGE_RATE_LIMIT; i += 1) {
        const path = i % 2 === 0 ? base() : `${base()}/rotate`;
        expect((await request(app).post(path).set('Authorization', bearer(captain))).status).toBe(200);
      }
      const limited = await request(app).post(base()).set('Authorization', bearer(captain));
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ status: 'error', message: INVITES_RATE_LIMIT_MESSAGE });
    });
  });

  describe('url del enlace y defensas', () => {
    it('APP_BASE_URL (appBaseUrl) manda sobre el primer origen de CORS', async () => {
      const custom = createApp({
        jwtSecret: TEST_JWT_SECRET,
        corsOrigins: ['https://preview.fenix.cl', 'https://app.fenix.cl'],
        appBaseUrl: 'https://app.fenix.cl',
      });
      const res = await request(custom).post(base()).set('Authorization', bearer(captain));
      expect(res.body.data.url).toBe(`https://app.fenix.cl/i/${res.body.data.token}`);
    });

    it('las tres rutas del capitán responden Cache-Control: no-store (llevan el token), también en 401/403', async () => {
      jest.spyOn(prisma.teamMember, 'findMany').mockResolvedValue([]);
      const responses = [
        await request(app).post(base()).set('Authorization', bearer(captain)),
        await request(app).get(base()).set('Authorization', bearer(captain)),
        await request(app).post(`${base()}/rotate`).set('Authorization', bearer(captain)),
        await request(app).get(base()),
        await request(app).get(base()).set('Authorization', bearer(player)),
      ];
      expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 401, 403]);
      for (const res of responses) {
        expect(res.headers['cache-control']).toBe('no-store');
      }
      // No se filtra a las demás rutas de /api/teams.
      const detail = await request(app).get(`/api/teams/${teamId}`).set('Authorization', bearer(captain));
      expect(detail.headers['cache-control']).toBeUndefined();
    });

    it('sin APP_BASE_URL usa el PRIMER origen de CORS como origen de la app', async () => {
      const custom = createApp({ jwtSecret: TEST_JWT_SECRET, corsOrigins: ['https://app.fenix.cl', 'https://otro.fenix.cl'] });
      const res = await request(custom).post(base()).set('Authorization', bearer(captain));
      expect(res.body.data.url).toBe(`https://app.fenix.cl/i/${res.body.data.token}`);
    });

    it('sin orígenes configurados cae al origen de desarrollo (nunca "undefined/i/…")', async () => {
      const custom = createApp({ jwtSecret: TEST_JWT_SECRET, corsOrigins: [] });
      const res = await request(custom).post(base()).set('Authorization', bearer(captain));
      expect(res.body.data.url).toBe(`${APP_URL}/i/${res.body.data.token}`);
    });

    it('authenticatedUserId es fail-closed: sin req.user → 401', () => {
      expect(() => authenticatedUserId({} as never)).toThrow(INVALID_SESSION_MESSAGE);
      expect(authenticatedUserId({ user: { userId: 'u1', email: 'a@b.cl' } } as never)).toBe('u1');
    });
  });

  describe('AC-2: POST /api/teams/:teamId/invite-link/rotate', () => {
    it('anula el anterior y devuelve uno nuevo; el anterior queda con revokedAt', async () => {
      const first = await request(app).post(base()).set('Authorization', bearer(captain));
      const rotated = await request(app).post(`${base()}/rotate`).set('Authorization', bearer(captain));
      expect(rotated.status).toBe(200);
      expect(rotated.body.data.token).not.toBe(first.body.data.token);
      expect(links).toHaveLength(2);
      expect(links[0].revokedAt).toEqual(NOW);
      expect(links[1].revokedAt).toBeNull();

      const oldView = await request(app).get(`/api/invites/${first.body.data.token}`);
      expect(oldView.status).toBe(410);
      expect(oldView.body.errors[0].code).toBe('INVITE_REVOKED');
      const oldAccept = await request(app).post(`/api/invites/${first.body.data.token}/accept`).set('Authorization', bearer(outsider));
      expect(oldAccept.status).toBe(410);
      expect(oldAccept.body.errors[0].code).toBe('INVITE_REVOKED');
    });

    it('sin enlace previo, crea uno', async () => {
      const res = await request(app).post(`${base()}/rotate`).set('Authorization', bearer(captain));
      expect(res.status).toBe(200);
      expect(links).toHaveLength(1);
    });
  });

  describe('AC-6: GET /api/teams/:teamId/invite-link', () => {
    it('sin enlace: { link: null, joined: [] }', async () => {
      jest.spyOn(prisma.teamMember, 'findMany').mockResolvedValue([]);
      const res = await request(app).get(base()).set('Authorization', bearer(captain));
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { link: null, joined: [] } });
    });

    it('con enlace vigente y altas: link + joined [{ userId, name, joinedAt }] sin correos', async () => {
      const link = seedLink(teamId);
      const findMany = jest.spyOn(prisma.teamMember, 'findMany').mockResolvedValue([
        { userId: 'u9', joinedAt: NOW, user: { nombre: 'Nueva', email: 'no@debe.salir' } },
      ] as never);
      const res = await request(app).get(base()).set('Authorization', bearer(captain));
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        link: {
          token: link.token,
          url: `${APP_URL}/i/${link.token}`,
          expiresAt: '2026-11-23T12:00:00.000Z',
          slotsLeft: null,
          createdAt: '2026-11-16T12:00:00.000Z',
        },
        joined: [{ userId: 'u9', name: 'Nueva', joinedAt: '2026-11-16T12:00:00.000Z' }],
      });
      expect(JSON.stringify(res.body)).not.toContain('@');
      // La consulta pide solo nombre (el correo ni se lee) y solo altas por enlace del equipo.
      expect(findMany).toHaveBeenCalledWith({
        where: { teamId, inviteLinkId: { not: null } },
        select: { userId: true, joinedAt: true, user: { select: { nombre: true } } },
        orderBy: [{ joinedAt: 'desc' }, { userId: 'asc' }],
      });
    });

    it('un enlace vencido o anulado no se muestra (link: null)', async () => {
      jest.spyOn(prisma.teamMember, 'findMany').mockResolvedValue([]);
      seedLink(teamId, { revokedAt: NOW });
      const revoked = await request(app).get(base()).set('Authorization', bearer(captain));
      expect(revoked.body.data.link).toBeNull();
      links.length = 0;
      seedLink(teamId, { expiresAt: NOW });
      const expired = await request(app).get(base()).set('Authorization', bearer(captain));
      expect(expired.body.data.link).toBeNull();
    });
  });

  describe('AC-4: GET /api/invites/:token (pública)', () => {
    it('sin sesión: equipo, comuna, plantel, capitán y próximo partido; sin correos ni jugadores; no-store', async () => {
      await __seedTeamComunas(teamId, ['nunoa', 'macul']);
      const link = seedLink(teamId);
      matchFindFirst.mockResolvedValue({
        startAt: new Date('2026-11-20T23:00:00.000Z'),
        venue: { name: 'Cancha Sur' },
        teams: [
          { teamId, team: { name: 'Los Cóndores' } },
          { teamId: 'rival', team: { name: 'Rivales FC' } },
        ],
      });
      const res = await request(app).get(`/api/invites/${link.token}`);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({
        status: 'success',
        data: {
          team: { id: teamId, name: 'Los Cóndores', sport: 'futbol', comuna: 'Macul', memberCount: 2, maxMembers: null },
          invitedBy: { name: 'Capi' },
          nextMatch: { rivalName: 'Rivales FC', startAt: '2026-11-20T23:00:00.000Z', venueName: 'Cancha Sur' },
          expiresAt: '2026-11-23T12:00:00.000Z',
          slotsLeft: null,
        },
      });
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain('@');
      expect(raw).not.toContain(captain.id);
      expect(raw).not.toContain(player.id);
      expect(raw).not.toContain('Jugadora');
      expect(raw).not.toContain(link.token);
      // Solo se lee el nombre del capitán; el próximo partido es confirmado y futuro.
      expect(captainFindFirst).toHaveBeenCalledWith({
        where: { teamId, role: 'capitan' },
        select: { user: { select: { nombre: true } } },
      });
      expect(matchFindFirst.mock.calls[0][0].where).toEqual({
        status: 'confirmado',
        startAt: { gt: NOW },
        teams: { some: { teamId } },
      });
    });

    it('sin comuna, sin partido y sin capitán legible: comuna null, nextMatch null, nombre vacío', async () => {
      const link = seedLink(teamId);
      captainFindFirst.mockResolvedValue(null);
      const res = await request(app).get(`/api/invites/${link.token}`);
      expect(res.status).toBe(200);
      expect(res.body.data.team.comuna).toBeNull();
      expect(res.body.data.nextMatch).toBeNull();
      expect(res.body.data.invitedBy).toEqual({ name: '' });
    });

    it('404 INVITE_NOT_FOUND: token inexistente, con forma inválida (sin tocar la base) y equipo archivado', async () => {
      const archivedId = __seedTeam({ name: 'Viejo', sport: 'futbol', archived: true }).id;
      const archivedLink = seedLink(archivedId);
      const expected = {
        status: 'error',
        message: 'Esta invitación no existe',
        errors: [{ field: 'token', code: 'INVITE_NOT_FOUND', message: 'Esta invitación no existe' }],
      };
      const unknown = await request(app).get(`/api/invites/${generateInviteToken()}`);
      const archived = await request(app).get(`/api/invites/${archivedLink.token}`);
      const findUnique = jest.spyOn(prisma.teamInviteLink, 'findUnique');
      const malformed = await request(app).get('/api/invites/abc');
      const tooLong = await request(app).get(`/api/invites/${'a'.repeat(44)}`);
      expect(findUnique).not.toHaveBeenCalled();
      for (const res of [unknown, archived, malformed, tooLong]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(expected);
      }
    });

    it('410 INVITE_EXPIRED en el instante exacto del vencimiento', async () => {
      const link = seedLink(teamId, { expiresAt: NOW });
      const res = await request(app).get(`/api/invites/${link.token}`);
      expect(res.status).toBe(410);
      expect(res.body.errors).toEqual([
        { field: 'token', code: 'INVITE_EXPIRED', message: 'Esta invitación venció. Pídele al capitán un enlace nuevo.' },
      ]);
    });

    it(`429 en la vista ${INVITE_VIEW_RATE_LIMIT + 1} del minuto por IP (también para tokens inválidos)`, async () => {
      for (let i = 0; i < INVITE_VIEW_RATE_LIMIT; i += 1) {
        expect((await request(app).get('/api/invites/abc')).status).toBe(404);
      }
      const limited = await request(app).get('/api/invites/abc');
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ status: 'error', message: INVITES_RATE_LIMIT_MESSAGE });
    });
  });

  describe('AC-5: POST /api/invites/:token/accept', () => {
    const accept = (token: string, user: TestUser): request.Test =>
      request(app).post(`/api/invites/${token}/accept`).set('Authorization', bearer(user));

    it('401 sin sesión (y no revela si el token existe)', async () => {
      const link = seedLink(teamId);
      for (const token of [link.token, generateInviteToken(), 'abc']) {
        const res = await request(app).post(`/api/invites/${token}/accept`);
        expect(res.status).toBe(401);
        expect(res.body).toEqual({ status: 'error', message: INVALID_SESSION_MESSAGE });
      }
    });

    it('agrega al usuario como jugador con inviteLinkId, bajo FOR NO KEY UPDATE del equipo (nunca FOR UPDATE: deadlock con addMember)', async () => {
      const link = seedLink(teamId);
      const create = jest.spyOn(prisma.teamMember, 'create');
      const res = await accept(link.token, outsider);
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).toEqual({ status: 'success', data: { teamId, alreadyMember: false } });
      expect(create).toHaveBeenCalledWith({ data: { teamId, userId: outsider.id, role: 'jugador', inviteLinkId: link.id } });
      expect(__storedTeamMembers().find((m) => m.userId === outsider.id)).toMatchObject({ teamId, role: 'jugador' });
      expect(__rawLockLog()).toEqual(['team:nokeyupdate']);
      expect(__transactionOptions()).toEqual([{ maxWait: 5000, timeout: 10000 }]);
    });

    it('idempotente: quien ya es miembro (jugador o capitán) recibe alreadyMember true y no se escribe', async () => {
      const link = seedLink(teamId);
      const create = jest.spyOn(prisma.teamMember, 'create');
      for (const user of [player, captain]) {
        const res = await accept(link.token, user);
        expect(res.status).toBe(200);
        expect(res.body.data).toEqual({ teamId, alreadyMember: true });
      }
      expect(create).not.toHaveBeenCalled();
      expect(__storedTeamMembers()).toHaveLength(2);
    });

    it('repetir la aceptación devuelve alreadyMember true', async () => {
      const link = seedLink(teamId);
      expect((await accept(link.token, outsider)).body.data.alreadyMember).toBe(false);
      expect((await accept(link.token, outsider)).body.data.alreadyMember).toBe(true);
      expect(__storedTeamMembers()).toHaveLength(3);
    });

    it('alta concurrente por addMember (P2002) → alreadyMember true, no 500', async () => {
      const link = seedLink(teamId);
      jest.spyOn(prisma.teamMember, 'create').mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
      const res = await accept(link.token, outsider);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ teamId, alreadyMember: true });
    });

    it('otro error de base no se traga: 500', async () => {
      const link = seedLink(teamId);
      jest.spyOn(prisma.teamMember, 'create').mockRejectedValue(new Error('boom'));
      expect((await accept(link.token, outsider)).status).toBe(500);
    });

    it('404 INVITE_NOT_FOUND: token inexistente, malformado o equipo archivado (sin alta)', async () => {
      const archivedId = __seedTeam({ name: 'Viejo', sport: 'futbol', archived: true }).id;
      const archivedLink = seedLink(archivedId);
      for (const token of [generateInviteToken(), 'abc', archivedLink.token]) {
        const res = await accept(token, outsider);
        expect(res.status).toBe(404);
        expect(res.body.errors).toEqual([{ field: 'token', code: 'INVITE_NOT_FOUND', message: 'Esta invitación no existe' }]);
      }
      expect(__storedTeamMembers()).toHaveLength(2);
    });

    it('404 si el enlace desaparece entre la búsqueda y el lock', async () => {
      const link = seedLink(teamId);
      jest
        .spyOn(prisma.teamInviteLink, 'findUnique')
        .mockResolvedValueOnce({ id: link.id, teamId } as never)
        .mockResolvedValueOnce(null as never);
      const res = await accept(link.token, outsider);
      expect(res.status).toBe(404);
      expect(res.body.errors[0].code).toBe('INVITE_NOT_FOUND');
    });

    it('410 INVITE_EXPIRED / INVITE_REVOKED: no agrega a nadie', async () => {
      const expired = seedLink(teamId, { expiresAt: NOW, revokedAt: NOW });
      const res = await accept(expired.token, outsider);
      expect(res.status).toBe(410);
      expect(res.body.errors[0].code).toBe('INVITE_EXPIRED');
      const revoked = seedLink(teamId, { revokedAt: NOW });
      const res2 = await accept(revoked.token, outsider);
      expect(res2.status).toBe(410);
      expect(res2.body.errors[0].code).toBe('INVITE_REVOKED');
      expect(__storedTeamMembers()).toHaveLength(2);
    });

    it('401 si la cuenta del token ya no existe (no intenta el alta)', async () => {
      const link = seedLink(teamId);
      const ghost = { id: 'ghost-user', email: 'ghost@fenix.app', nombre: 'Ghost' };
      const res = await accept(link.token, ghost);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ status: 'error', message: INVALID_SESSION_MESSAGE });
      expect(__storedTeamMembers()).toHaveLength(2);
    });

    it(`429 en la aceptación ${INVITE_ACCEPT_RATE_LIMIT + 1} del minuto, por usuario (otro usuario no se ve afectado)`, async () => {
      for (let i = 0; i < INVITE_ACCEPT_RATE_LIMIT; i += 1) {
        expect((await accept('abc', outsider)).status).toBe(404);
      }
      const limited = await accept('abc', outsider);
      expect(limited.status).toBe(429);
      expect(limited.body).toEqual({ status: 'error', message: INVITES_RATE_LIMIT_MESSAGE });
      expect((await accept('abc', player)).status).toBe(404);
    });
  });

  describe('cupos (servicio con tope inyectado; hoy el equipo no tiene tope)', () => {
    const service = (maxMembers: number): InvitesService => new InvitesService({ appBaseUrl: APP_URL, maxMembers });

    it('slotsLeft y maxMembers reflejan el tope en las tres vistas', async () => {
      jest.spyOn(prisma.teamMember, 'findMany').mockResolvedValue([]);
      const created = await service(5).createOrGet(captain.id, teamId);
      expect(created.slotsLeft).toBe(3);
      expect((await service(5).createOrGet(captain.id, teamId)).slotsLeft).toBe(3);
      expect((await service(5).getForCaptain(captain.id, teamId)).link?.slotsLeft).toBe(3);
      const view = await service(5).getPublic(created.token);
      expect(view.team).toMatchObject({ memberCount: 2, maxMembers: 5 });
      expect(view.slotsLeft).toBe(3);
    });

    it('equipo completo: vista y aceptación → 409 TEAM_FULL; quien ya es miembro sigue recibiendo alreadyMember', async () => {
      const link = seedLink(teamId);
      await expect(service(2).getPublic(link.token)).rejects.toMatchObject({
        status: 409,
        errors: [{ field: 'token', code: 'TEAM_FULL', message: 'El equipo ya completó sus cupos' }],
      });
      await expect(service(2).accept(outsider.id, link.token)).rejects.toMatchObject({ status: 409 });
      expect(__storedTeamMembers()).toHaveLength(2);
      await expect(service(2).accept(player.id, link.token)).resolves.toEqual({ teamId, alreadyMember: true });
    });

    it('con cupo libre acepta; el último cupo se ocupa una sola vez', async () => {
      const link = seedLink(teamId);
      await expect(service(3).accept(outsider.id, link.token)).resolves.toEqual({ teamId, alreadyMember: false });
      const late = await seedUser('tarde@fenix.app', 'Tarde');
      await expect(service(3).accept(late.id, link.token)).rejects.toMatchObject({ status: 409 });
    });
  });

  describe('punto de conexión de notificaciones (SCRUM-195)', () => {
    class SpyService extends InvitesService {
      calls: Array<{ tx: unknown; event: MemberJoinedViaInviteEvent; memberAlreadyInserted: boolean }> = [];
      failWith: Error | null = null;
      protected override async onMemberJoined(tx: never, event: MemberJoinedViaInviteEvent): Promise<void> {
        const inserted = __storedTeamMembers().some((m) => m.teamId === event.teamId && m.userId === event.userId);
        this.calls.push({ tx, event, memberAlreadyInserted: inserted });
        if (this.failWith) {
          throw this.failWith;
        }
      }
    }

    it('se llama DENTRO de la transacción (recibe el tx), después del alta, una vez por alta real y nunca en alreadyMember', async () => {
      const link = seedLink(teamId);
      const service = new SpyService({ appBaseUrl: APP_URL });
      await service.accept(outsider.id, link.token);
      await service.accept(outsider.id, link.token);
      await service.accept(player.id, link.token);
      expect(service.calls).toHaveLength(1);
      expect(service.calls[0].event).toEqual({
        teamId,
        userId: outsider.id,
        inviteLinkId: link.id,
        captainUserId: captain.id,
      });
      expect(service.calls[0].memberAlreadyInserted).toBe(true);
      // El mock corre la transacción sobre el propio cliente: el tx recibido es ese cliente.
      expect(service.calls[0].tx).toBe(prisma);
    });

    it('no se llama cuando el alta la hizo addMember en paralelo (rama P2002)', async () => {
      const link = seedLink(teamId);
      const service = new SpyService({ appBaseUrl: APP_URL });
      jest.spyOn(prisma.teamMember, 'create').mockRejectedValue(Object.assign(new Error('unique'), { code: 'P2002' }));
      await expect(service.accept(outsider.id, link.token)).resolves.toEqual({ teamId, alreadyMember: true });
      expect(service.calls).toHaveLength(0);
    });

    it('si el hook lanza, la aceptación falla con ese error (en Postgres real la transacción revierte el alta)', async () => {
      const link = seedLink(teamId);
      const service = new SpyService({ appBaseUrl: APP_URL });
      service.failWith = new Error('notificaciones caídas');
      await expect(service.accept(outsider.id, link.token)).rejects.toThrow('notificaciones caídas');
    });
  });

  describe('SCRUM-192 · TEAM_MEMBER_JOINED al aceptar', () => {
    it('alta real → UNA notificación al capitán, con actor = quien entró y el equipo', async () => {
      const link = seedLink(teamId);
      await new InvitesService({ appBaseUrl: APP_URL }).accept(outsider.id, link.token);
      expect(__storedNotifications()).toEqual([
        expect.objectContaining({
          userId: captain.id,
          type: 'TEAM_MEMBER_JOINED',
          category: 'equipo',
          actorId: outsider.id,
          teamId,
          matchId: null,
          postId: null,
          commentId: null,
        }),
      ]);
      // El capitán se lee SIN lock (findFirst simple), con la capitanía del equipo.
      expect(captainFindFirst).toHaveBeenCalledWith({ where: { teamId, role: 'capitan' }, select: { userId: true } });
    });

    it('alreadyMember (reintento o ya era miembro) → sin notificación nueva', async () => {
      const link = seedLink(teamId);
      const service = new InvitesService({ appBaseUrl: APP_URL });
      await service.accept(outsider.id, link.token);
      await service.accept(outsider.id, link.token);
      await service.accept(player.id, link.token);
      expect(__storedNotifications()).toHaveLength(1);
    });

    it('equipo sin capitán → el alta se hace igual y no hay notificación', async () => {
      captainFindFirst.mockResolvedValue(null);
      const link = seedLink(teamId);
      await expect(new InvitesService({ appBaseUrl: APP_URL }).accept(outsider.id, link.token)).resolves.toEqual({
        teamId,
        alreadyMember: false,
      });
      expect(__storedNotifications()).toHaveLength(0);
    });

    it('el capitán que acepta su propio enlace (ya miembro) no se notifica a sí mismo', async () => {
      const link = seedLink(teamId);
      await new InvitesService({ appBaseUrl: APP_URL }).accept(captain.id, link.token);
      expect(__storedNotifications()).toHaveLength(0);
    });
  });

  describe('M2: quitar a un miembro anula el enlace vigente', () => {
    it('DELETE /members/:userId → el enlace queda anulado y ya no sirve; el capitán obtiene otro', async () => {
      const link = seedLink(teamId);
      const removed = await request(app).delete(`/api/teams/${teamId}/members/${player.id}`).set('Authorization', bearer(captain));
      expect(removed.status).toBe(204);
      expect(link.revokedAt).toEqual(NOW);
      const back = await request(app).post(`/api/invites/${link.token}/accept`).set('Authorization', bearer(player));
      expect(back.status).toBe(410);
      expect(back.body.errors[0].code).toBe('INVITE_REVOKED');
      expect(__storedTeamMembers().some((m) => m.userId === player.id)).toBe(false);
      const fresh = await request(app).post(base()).set('Authorization', bearer(captain));
      expect(fresh.status).toBe(200);
      expect(fresh.body.data.token).not.toBe(link.token);
    });

    it('si no se quitó a nadie (404 / 409), el enlace sigue vigente', async () => {
      const link = seedLink(teamId);
      const missing = await request(app).delete(`/api/teams/${teamId}/members/${outsider.id}`).set('Authorization', bearer(captain));
      expect(missing.status).toBe(404);
      const self = await request(app).delete(`/api/teams/${teamId}/members/${captain.id}`).set('Authorization', bearer(captain));
      expect(self.status).toBe(409);
      expect(link.revokedAt).toBeNull();
    });

    it('solo anula el enlace de ESE equipo', async () => {
      const otherTeam = __seedTeam({ name: 'Otro', sport: 'futbol' }).id;
      const other = seedLink(otherTeam);
      seedLink(teamId);
      await request(app).delete(`/api/teams/${teamId}/members/${player.id}`).set('Authorization', bearer(captain));
      expect(other.revokedAt).toBeNull();
    });
  });
});
