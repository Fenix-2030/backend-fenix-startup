import request from 'supertest';
import {
  bearer,
  createMatchViaApi,
  createTestApp,
  proposalBody,
  seedProposalWorld,
  freezeMatchesClock,
} from '../../helpers/matchesTestUtils';
import {
  isMatchResponseExpired,
  toMatchDetail,
  toMatchSide,
  toMatchSummary,
  toMatchTeamView,
  toMatchTeamViews,
  toMatchVenueView,
  toMatchViewer,
  type MatchRow,
  type MatchViewerView,
} from '../../../src/modules/matches/serialization';
import { __resetMockPrisma } from '../../helpers/prismaMock';

const TEAM_A = { id: 'team-a', name: 'Los Pumas', sport: 'futbol', logoUrl: null };
const TEAM_B = { id: 'team-b', name: 'Los Tigres', sport: 'futbol', logoUrl: 'https://cdn.fenix.app/b.png' };

const BASE_ROW: MatchRow = {
  id: 'match-1',
  sport: 'futbol',
  venueId: 'venue-1',
  startAt: new Date('2030-01-15T18:00:00.000Z'),
  endAt: new Date('2030-01-15T19:00:00.000Z'),
  status: 'propuesto',
  ownerId: 'user-owner',
  createdAt: new Date('2030-01-01T12:00:00.000Z'),
  updatedAt: new Date('2030-01-02T12:00:00.000Z'),
  venue: {
    id: 'venue-1',
    name: 'Cancha Central',
    address: 'Av. Uno 123',
    city: 'Córdoba',
    comunaId: null,
    pricePerHour: null,
    priceFormat: null,
    priceNote: null,
  },
  // Rival primero a propósito: la serialización ordena proponente → rival.
  teams: [
    { matchId: 'match-1', teamId: 'team-b', side: 'rival', team: TEAM_B },
    { matchId: 'match-1', teamId: 'team-a', side: 'proponente', team: TEAM_A },
  ],
};

const VIEWER: MatchViewerView = {
  isOwner: true,
  myTeamSide: 'proponente',
  canAccept: false,
  canReject: false,
  canCancel: true,
};

describe('Serialización (SCRUM-17 AC-10 + SCRUM-39 §8)', () => {
  // SCRUM-93: startAt ≤ now + 365 d; las fechas fijas de 2030 requieren un reloj fijo.
  beforeEach(() => {
    freezeMatchesClock();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('MatchSummary expone EXACTAMENTE los campos del contrato (incluye viewer)', () => {
    const summary = toMatchSummary(BASE_ROW, VIEWER);

    expect(Object.keys(summary).sort()).toEqual(
      ['closure', 'createdAt', 'endAt', 'id', 'message', 'ownerId', 'sport', 'startAt', 'status', 'teams', 'venue', 'viewer'].sort(),
    );
    // SCRUM-199: `closure` (null por omisión, igual que el detalle).
    expect(summary.closure).toBeNull();
    expect(summary.startAt).toBe('2030-01-15T18:00:00.000Z');
    expect(summary.createdAt).toBe('2030-01-01T12:00:00.000Z');
    expect(summary.viewer).toBe(VIEWER);
    expect(summary.teams).toEqual([
      { ...TEAM_A, side: 'proponente' },
      { ...TEAM_B, side: 'rival' },
    ]);
  });

  it('MatchDetail expone EXACTAMENTE los campos del contrato con owner {id,name} (SCRUM-42: sin email)', () => {
    // Aunque la fila traiga email (p. ej. un select más amplio), NO se serializa.
    const row = { id: 'user-owner', email: 'capitan@fenix.app', nombre: 'Capitán' };
    const detail = toMatchDetail(BASE_ROW, row, VIEWER);

    expect(Object.keys(detail).sort()).toEqual(
      [
        'cancellation',
        'closure',
        'createdAt',
        'endAt',
        'id',
        'message',
        'owner',
        'ownerId',
        'sport',
        'startAt',
        'status',
        'teams',
        'updatedAt',
        'venue',
        'viewer',
      ].sort(),
    );
    expect(detail.owner).toEqual({ id: 'user-owner', name: 'Capitán' });
    expect(Object.keys(detail.owner).sort()).toEqual(['id', 'name']);
    expect(JSON.stringify(detail)).not.toContain('capitan@fenix.app');
    expect(detail.updatedAt).toBe('2030-01-02T12:00:00.000Z');
  });

  it('MatchTeamView: side null para legado y para tokens desconocidos', () => {
    expect(toMatchTeamView({ matchId: 'm', teamId: 'team-a', team: TEAM_A })).toEqual({ ...TEAM_A, side: null });
    expect(toMatchTeamView({ matchId: 'm', teamId: 'team-a', side: 'local', team: TEAM_A }).side).toBeNull();
    expect(toMatchSide('rival')).toBe('rival');
    expect(toMatchSide(undefined)).toBeNull();
  });

  it('toMatchTeamViews ordena proponente, rival y legados por id', () => {
    const views = toMatchTeamViews([
      { matchId: 'm', teamId: 'z', side: null, team: { ...TEAM_A, id: 'z' } },
      { matchId: 'm', teamId: 'y', side: null, team: { ...TEAM_A, id: 'y' } },
      { matchId: 'm', teamId: 'y', side: null, team: { ...TEAM_A, id: 'y' } },
      { matchId: 'm', teamId: 'b', side: 'rival', team: TEAM_B },
      { matchId: 'm', teamId: 'a', side: 'proponente', team: TEAM_A },
    ]);
    expect(views.map((v) => v.id)).toEqual(['team-a', 'team-b', 'y', 'y', 'z']);
    expect(toMatchTeamViews(undefined)).toEqual([]);
  });

  it('inconsistencias de datos → 500 defensivo', () => {
    expect(() => toMatchTeamView({ matchId: 'm', teamId: 't', team: null })).toThrow(
      'Inconsistencia de datos: partido con equipo inexistente',
    );
    expect(() => toMatchVenueView(null)).toThrow('Inconsistencia de datos: partido sin cancha');
    expect(() => toMatchDetail(BASE_ROW, null, VIEWER)).toThrow('Inconsistencia de datos: partido sin dueño');
  });

  describe('MatchVenueView.comuna (SCRUM-123)', () => {
    const VENUE = { id: 'venue-1', name: 'Cancha Central', address: 'Av. Uno 123', city: 'Santiago' };
    const COMUNA = { id: 'comuna-nunoa', nombre: 'Ñuñoa', region: 'RM' };
    const NO_PRICE = { pricePerHour: null, priceFormat: null, priceNote: null };

    it('cancha con comuna → { id, nombre } (sin region) y el resto de campos intacto', () => {
      const view = toMatchVenueView({ ...VENUE, ...NO_PRICE, comunaId: COMUNA.id, comuna: COMUNA });
      expect(view).toEqual({ ...VENUE, comuna: { id: 'comuna-nunoa', nombre: 'Ñuñoa' }, price: null });
      expect(Object.keys(view).sort()).toEqual(['address', 'city', 'comuna', 'id', 'name', 'price']);
      expect(Object.keys(view.comuna ?? {}).sort()).toEqual(['id', 'nombre']);
    });

    it('cancha sin comuna (comunaId null) → comuna null', () => {
      expect(toMatchVenueView({ ...VENUE, ...NO_PRICE, comunaId: null })).toEqual({ ...VENUE, comuna: null, price: null });
      expect(toMatchVenueView({ ...VENUE, ...NO_PRICE, comunaId: null, comuna: null }).comuna).toBeNull();
    });

    it('comunaId sin la relación incluida → 500 defensivo (nunca null silencioso)', () => {
      expect(() => toMatchVenueView({ ...VENUE, ...NO_PRICE, comunaId: COMUNA.id })).toThrow(
        'Inconsistencia de datos: cancha sin comuna',
      );
      expect(() => toMatchVenueView({ ...VENUE, ...NO_PRICE, comunaId: COMUNA.id, comuna: null })).toThrow(
        'Inconsistencia de datos: cancha sin comuna',
      );
    });

    it('MatchSummary y MatchDetail exponen venue.comuna (con y sin comuna)', () => {
      const withComuna: MatchRow = { ...BASE_ROW, venue: { ...VENUE, ...NO_PRICE, comunaId: COMUNA.id, comuna: COMUNA } };
      const owner = { id: 'user-owner', nombre: 'Capitán' };
      expect(toMatchSummary(withComuna, VIEWER).venue.comuna).toEqual({ id: 'comuna-nunoa', nombre: 'Ñuñoa' });
      expect(toMatchDetail(withComuna, owner, VIEWER).venue.comuna).toEqual({ id: 'comuna-nunoa', nombre: 'Ñuñoa' });
      expect(toMatchSummary(BASE_ROW, VIEWER).venue.comuna).toBeNull();
      expect(toMatchDetail(BASE_ROW, owner, VIEWER).venue).toEqual({
        id: 'venue-1',
        name: 'Cancha Central',
        address: 'Av. Uno 123',
        city: 'Córdoba',
        comuna: null,
        price: null,
      });
    });

    it('SCRUM-222: MatchVenueView.price sale de las columnas de la cancha (objeto o null)', () => {
      const base = { ...VENUE, ...NO_PRICE, comunaId: null };
      const priced = { ...base, pricePerHour: 25000, priceFormat: 'f7', priceNote: 'Con camarines' };
      const expected = { perHour: 25000, format: 'f7', note: 'Con camarines' };
      expect(toMatchVenueView(priced).price).toEqual(expected);
      expect(toMatchVenueView({ ...priced, priceFormat: null, priceNote: null }).price).toEqual({
        perHour: 25000,
        format: null,
        note: null,
      });
      // Sin precio: null. (SCRUM-231: las columnas son obligatorias en el tipo, un `select` parcial no compila.)
      expect(toMatchVenueView({ ...base, pricePerHour: null, priceFormat: null, priceNote: null }).price).toBeNull();
      // Manda pricePerHour: formato o nota sin precio no se exponen.
      expect(toMatchVenueView({ ...base, priceFormat: 'f7', priceNote: 'huérfana' }).price).toBeNull();

      const owner = { id: 'user-owner', nombre: 'Capitán' };
      const row: MatchRow = { ...BASE_ROW, venue: priced };
      expect(toMatchSummary(row, VIEWER).venue.price).toEqual(expected);
      expect(toMatchDetail(row, owner, VIEWER).venue.price).toEqual(expected);
      expect(toMatchSummary(BASE_ROW, VIEWER).venue.price).toBeNull();
    });
  });

  describe('toMatchViewer (AC-19)', () => {
    it('capitán del rival en propuesto → canAccept/canReject', () => {
      expect(toMatchViewer(BASE_ROW, 'user-r', [{ teamId: 'team-b', role: 'capitan' }])).toEqual({
        isOwner: false,
        myTeamSide: 'rival',
        canAccept: true,
        canReject: true,
        canCancel: false,
      });
    });

    it('capitán del PROPONENTE nunca puede aceptar (el rival sale de side, no de la capitanía)', () => {
      const viewer = toMatchViewer(BASE_ROW, 'user-x', [{ teamId: 'team-a', role: 'capitan' }]);
      expect(viewer).toMatchObject({ myTeamSide: 'proponente', canAccept: false, canReject: false });
    });

    it('legado (sin side) → myTeamSide null y sin acciones de respuesta', () => {
      const legacy: MatchRow = {
        ...BASE_ROW,
        teams: [
          { matchId: 'match-1', teamId: 'team-a', side: null, team: TEAM_A },
          { matchId: 'match-1', teamId: 'team-b', side: null, team: TEAM_B },
        ],
      };
      expect(toMatchViewer(legacy, 'user-owner', [{ teamId: 'team-b', role: 'capitan' }])).toEqual({
        isOwner: true,
        myTeamSide: null,
        canAccept: false,
        canReject: false,
        canCancel: true,
      });
    });

    it.each([
      { status: 'propuesto', canCancel: true },
      { status: 'confirmado', canCancel: true },
      { status: 'rechazado', canCancel: false },
      { status: 'cancelado', canCancel: false },
    ])('owner en $status → canCancel=$canCancel', ({ status, canCancel }) => {
      expect(toMatchViewer({ ...BASE_ROW, status }, 'user-owner', []).canCancel).toBe(canCancel);
    });

    // SCRUM-95 AC-3/AC-4: el desafío vencido no se puede responder (límite exacto incluido).
    it.each([
      { label: '1 ms antes de startAt', offset: -1, expected: true },
      { label: 'startAt == now (límite exacto)', offset: 0, expected: false },
      { label: 'fecha pasada', offset: 1, expected: false },
    ])('capitán del rival, $label → canAccept/canReject = $expected', ({ offset, expected }) => {
      const now = new Date(BASE_ROW.startAt.getTime() + offset);
      const viewer = toMatchViewer(BASE_ROW, 'user-r', [{ teamId: 'team-b', role: 'capitan' }], now);
      expect(viewer).toMatchObject({ canAccept: expected, canReject: expected });
    });

    it('SCRUM-19: desde la hora de inicio el owner ya no puede cancelar (canCancel=false)', () => {
      const now = new Date(BASE_ROW.startAt.getTime() + 1);
      expect(toMatchViewer(BASE_ROW, 'user-owner', [], now).canCancel).toBe(false);
    });

    it('isMatchResponseExpired: true desde startAt inclusive', () => {
      const start = BASE_ROW.startAt;
      expect(isMatchResponseExpired(start, new Date(start.getTime() - 1))).toBe(false);
      expect(isMatchResponseExpired(start, start)).toBe(true);
      expect(isMatchResponseExpired(start, new Date(start.getTime() + 1))).toBe(true);
    });

    it('sin teams cargados → todo en false salvo isOwner', () => {
      expect(toMatchViewer({ ...BASE_ROW, teams: undefined }, 'user-owner', [])).toEqual({
        isOwner: true,
        myTeamSide: null,
        canAccept: false,
        canReject: false,
        canCancel: true,
      });
    });
  });

  it('la respuesta de API NO expone passwordHash ni ningún email (SCRUM-42)', async () => {
    const app = createTestApp();
    const { actors, scenario } = await seedProposalWorld();

    const created = await createMatchViaApi(app, actors.proposer, proposalBody(scenario));
    const res = await request(app)
      .get(`/api/matches/${created.id}`)
      .set('Authorization', bearer(actors.rivalCaptain));

    expect(res.status).toBe(200);
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('passwordHash');
    expect(raw).not.toContain('mock-password-hash');
    expect(raw).not.toContain(actors.rivalPlayer.email);
    expect(raw).not.toContain(actors.proposer.email);
    expect(raw).not.toContain('"email"');
    expect(res.body.data.owner).toEqual({ id: actors.proposer.id, name: actors.proposer.nombre });

    const list = await request(app).get('/api/matches').set('Authorization', bearer(actors.rivalCaptain));
    expect(JSON.stringify(list.body)).not.toContain('"email"');
  });
});
