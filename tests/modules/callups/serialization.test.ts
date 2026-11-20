import {
  callupClosedError,
  isCallupClosed,
  toCallupView,
  type CallupMemberRow,
  type CallupRow,
} from '../../../src/modules/callups/serialization';

/** SCRUM-226 · reglas puras y forma exacta de `Callup` (CONTRATO §4). */
const NOW = new Date('2029-10-20T12:00:00.000Z');
const HOUR = 3600_000;

describe('convocatoria: ventana y serialización (SCRUM-226)', () => {
  describe('isCallupClosed', () => {
    const future = new Date(NOW.getTime() + HOUR);

    it.each([['propuesto'], ['confirmado']])('%s y sin empezar → abierta', (status) => {
      expect(isCallupClosed({ status, startAt: future }, NOW)).toBe(false);
    });

    it.each([['rechazado'], ['cancelado'], ['otro']])('%s → cerrada aunque falte para el inicio', (status) => {
      expect(isCallupClosed({ status, startAt: future }, NOW)).toBe(true);
    });

    it('límite exacto: startAt == now ya está cerrada; un milisegundo antes sigue abierta', () => {
      expect(isCallupClosed({ status: 'confirmado', startAt: NOW }, NOW)).toBe(true);
      expect(isCallupClosed({ status: 'confirmado', startAt: new Date(NOW.getTime() + 1) }, NOW)).toBe(false);
      expect(isCallupClosed({ status: 'propuesto', startAt: new Date(NOW.getTime() - 1) }, NOW)).toBe(true);
    });

    it('el error lleva el código del contrato', () => {
      const error = callupClosedError();
      expect(error.status).toBe(409);
      expect(error.errors).toEqual([{ field: 'match', code: 'CALLUP_CLOSED', message: error.message }]);
    });
  });

  describe('toCallupView', () => {
    const team = { id: 't1', name: 'Los Pumas' };
    const member = (userId: string, nombre: string, role = 'jugador'): CallupMemberRow => ({ userId, role, user: { nombre } });
    const row = (userId: string, role: string, response: string | null = null): CallupRow => ({
      userId,
      role,
      response,
      respondedAt: response ? new Date('2029-10-19T10:00:00.000Z') : null,
    });
    const members = [
      member('cap', 'Camila', 'capitan'),
      member('u-b', 'Álvaro'),
      member('u-a', 'álvaro'),
      member('u-z', 'Zoe'),
      member('u-n', 'Nico'),
      member('u-x', 'Bruno'),
    ];
    const rows = [
      row('u-z', 'banca', 'voy'),
      row('u-b', 'titular', 'no_puedo'),
      row('cap', 'titular', 'voy'),
      row('u-a', 'titular'),
      row('u-n', 'banca'),
    ];

    it('capitán: forma exacta, titulares primero, por nombre (sin distinguir tildes ni mayúsculas) y por id', () => {
      const view = toCallupView({ team, members, rows, viewerId: 'cap', closed: false });
      expect(view).toEqual({
        teamId: 't1',
        teamName: 'Los Pumas',
        canEdit: true,
        closed: false,
        players: [
          { userId: 'u-a', name: 'álvaro', isCaptain: false, role: 'titular', response: null, respondedAt: null },
          { userId: 'u-b', name: 'Álvaro', isCaptain: false, role: 'titular', response: 'no_puedo', respondedAt: '2029-10-19T10:00:00.000Z' },
          { userId: 'cap', name: 'Camila', isCaptain: true, role: 'titular', response: 'voy', respondedAt: '2029-10-19T10:00:00.000Z' },
          { userId: 'u-n', name: 'Nico', isCaptain: false, role: 'banca', response: null, respondedAt: null },
          { userId: 'u-z', name: 'Zoe', isCaptain: false, role: 'banca', response: 'voy', respondedAt: '2029-10-19T10:00:00.000Z' },
        ],
        counts: { titulares: 3, banca: 2, voy: 2, noPuedo: 1, sinResponder: 2 },
        mine: { role: 'titular', response: 'voy' },
        notConvened: [{ userId: 'u-x', name: 'Bruno' }],
      });
      expect(Object.keys(view)).toEqual(['teamId', 'teamName', 'canEdit', 'closed', 'players', 'counts', 'mine', 'notConvened']);
    });

    it('mismo nombre → desempata por id, sea cual sea el orden de llegada', () => {
      const twins = [member('cap', 'Camila', 'capitan'), member('t-2', 'Tomás'), member('t-1', 'Tomás')];
      for (const order of [['t-1', 't-2'], ['t-2', 't-1']]) {
        const view = toCallupView({ team, members: twins, rows: order.map((id) => row(id, 'banca')), viewerId: 'cap', closed: false });
        expect(view.players.map((player) => player.userId)).toEqual(['t-1', 't-2']);
      }
      const none = toCallupView({ team, members: twins, rows: [], viewerId: 'cap', closed: false });
      expect(none.notConvened?.map((player) => player.userId)).toEqual(['cap', 't-1', 't-2']);
    });

    it('jugador: notConvened null, canEdit false y su propia fila en mine', () => {
      const view = toCallupView({ team, members, rows, viewerId: 'u-b', closed: false });
      expect(view.notConvened).toBeNull();
      expect(view.canEdit).toBe(false);
      expect(view.mine).toEqual({ role: 'titular', response: 'no_puedo' });
      expect(view.players).toHaveLength(5);
    });

    it('jugador no convocado → mine null; cerrada → el capitán no edita pero sigue viendo notConvened', () => {
      expect(toCallupView({ team, members, rows, viewerId: 'u-x', closed: false }).mine).toBeNull();
      const closed = toCallupView({ team, members, rows, viewerId: 'cap', closed: true });
      expect(closed).toMatchObject({ canEdit: false, closed: true, notConvened: [{ userId: 'u-x', name: 'Bruno' }] });
    });

    it('sin convocatoria guardada: players [] y todo el plantel en notConvened (ordenado)', () => {
      const view = toCallupView({ team, members, rows: [], viewerId: 'cap', closed: false });
      expect(view.players).toEqual([]);
      expect(view.counts).toEqual({ titulares: 0, banca: 0, voy: 0, noPuedo: 0, sinResponder: 0 });
      expect(view.mine).toBeNull();
      expect(view.notConvened?.map((player) => player.userId)).toEqual(['u-a', 'u-b', 'u-x', 'cap', 'u-n', 'u-z']);
    });

    it('fila de alguien que ya no es miembro: no aparece ni cuenta (tampoco en notConvened)', () => {
      const view = toCallupView({ team, members, rows: [...rows, row('ex', 'titular', 'voy')], viewerId: 'cap', closed: false });
      expect(view.players.map((player) => player.userId)).not.toContain('ex');
      expect(view.counts).toEqual({ titulares: 3, banca: 2, voy: 2, noPuedo: 1, sinResponder: 2 });
      expect(JSON.stringify(view)).not.toContain('"ex"');
    });

    it('defensivo: miembro sin usuario cargado → nombre vacío; tokens fuera del enum no salen', () => {
      const view = toCallupView({
        team,
        members: [{ userId: 'cap', role: 'capitan' }, { userId: 'u1', role: 'jugador', user: null }],
        rows: [{ userId: 'cap', role: 'banca', response: 'tal_vez', respondedAt: NOW }],
        viewerId: 'cap',
        closed: false,
      });
      expect(view.players).toEqual([
        { userId: 'cap', name: '', isCaptain: true, role: 'banca', response: null, respondedAt: null },
      ]);
      expect(view.notConvened).toEqual([{ userId: 'u1', name: '' }]);
    });

    it('quien consulta sin estar en el plantel (no debería pasar): sin permisos de capitán', () => {
      const view = toCallupView({ team, members, rows, viewerId: 'ajeno', closed: false });
      expect(view).toMatchObject({ canEdit: false, mine: null, notConvened: null });
    });
  });
});
