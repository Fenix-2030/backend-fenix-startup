import {
  attendanceList,
  attendanceNotAvailableError,
  isAttendanceAvailable,
  toAttendanceView,
  type AttendanceMemberRow,
} from '../../../src/modules/attendance/serialization';

/** SCRUM-228 · reglas puras y forma exacta de `Attendance` (CONTRATO §5). */
const NOW = new Date('2029-10-20T12:00:00.000Z');
const HOUR = 3600_000;

describe('asistencia: disponibilidad y serialización (SCRUM-228)', () => {
  describe('isAttendanceAvailable', () => {
    const ended = new Date(NOW.getTime() - HOUR);

    it('confirmado y terminado, sin cerrar o cerrado como jugado → disponible', () => {
      expect(isAttendanceAvailable({ status: 'confirmado', endAt: ended, closureStatus: null }, NOW)).toBe(true);
      expect(isAttendanceAvailable({ status: 'confirmado', endAt: ended }, NOW)).toBe(true);
      expect(isAttendanceAvailable({ status: 'confirmado', endAt: ended, closureStatus: 'jugado' }, NOW)).toBe(true);
    });

    it('cerrado como "no se jugó" → no disponible', () => {
      expect(isAttendanceAvailable({ status: 'confirmado', endAt: ended, closureStatus: 'no_jugado' }, NOW)).toBe(false);
    });

    it.each([['propuesto'], ['rechazado'], ['cancelado'], ['otro']])('partido %s → no disponible aunque la hora haya pasado', (status) => {
      expect(isAttendanceAvailable({ status, endAt: ended, closureStatus: null }, NOW)).toBe(false);
    });

    it('límite exacto: endAt == now ya está disponible; un milisegundo antes todavía no', () => {
      expect(isAttendanceAvailable({ status: 'confirmado', endAt: NOW }, NOW)).toBe(true);
      expect(isAttendanceAvailable({ status: 'confirmado', endAt: new Date(NOW.getTime() + 1) }, NOW)).toBe(false);
    });

    it('el error lleva el código del contrato', () => {
      const error = attendanceNotAvailableError();
      expect(error.status).toBe(409);
      expect(error.errors).toEqual([{ field: 'match', code: 'ATTENDANCE_NOT_AVAILABLE', message: error.message }]);
    });
  });

  const member = (userId: string, nombre: string, role = 'jugador'): AttendanceMemberRow => ({ userId, role, user: { nombre } });
  const members = [
    member('cap', 'Camila', 'capitan'),
    member('u-z', 'Zoe'),
    member('u-b', 'Álvaro'),
    member('u-a', 'álvaro'),
    member('u-n', 'Nico'),
  ];

  describe('attendanceList', () => {
    it('con convocatoria: solo los convocados, titulares primero y por nombre; con su puesto', () => {
      const list = attendanceList(members, [
        { userId: 'u-z', role: 'titular' },
        { userId: 'cap', role: 'banca' },
        { userId: 'u-b', role: 'titular' },
        { userId: 'u-a', role: 'banca' },
      ]);
      expect(list).toEqual([
        { userId: 'u-b', name: 'Álvaro', role: 'titular' },
        { userId: 'u-z', name: 'Zoe', role: 'titular' },
        { userId: 'u-a', name: 'álvaro', role: 'banca' },
        { userId: 'cap', name: 'Camila', role: 'banca' },
      ]);
    });

    it('sin convocatoria: todos los miembros actuales con role null, por nombre y, a igual nombre, por id', () => {
      expect(attendanceList(members, [])).toEqual([
        { userId: 'u-a', name: 'álvaro', role: null },
        { userId: 'u-b', name: 'Álvaro', role: null },
        { userId: 'cap', name: 'Camila', role: null },
        { userId: 'u-n', name: 'Nico', role: null },
        { userId: 'u-z', name: 'Zoe', role: null },
      ]);
      expect(attendanceList([...members].reverse(), []).map((entry) => entry.userId)).toEqual(['u-a', 'u-b', 'cap', 'u-n', 'u-z']);
    });

    it('fila de convocatoria de alguien que ya no es miembro: no entra en la lista', () => {
      const list = attendanceList(members, [
        { userId: 'ex', role: 'titular' },
        { userId: 'u-n', role: 'titular' },
      ]);
      expect(list.map((entry) => entry.userId)).toEqual(['u-n']);
    });

    it('defensivo: miembro sin usuario cargado → nombre vacío; rol fuera del enum → banca', () => {
      expect(attendanceList([{ userId: 'u1', role: 'jugador' }, { userId: 'u2', role: 'jugador', user: null }], [{ userId: 'u2', role: 'otro' }])).toEqual([
        { userId: 'u2', name: '', role: 'banca' },
      ]);
    });
  });

  describe('toAttendanceView', () => {
    const callup = [
      { userId: 'cap', role: 'titular' },
      { userId: 'u-z', role: 'titular' },
      { userId: 'u-n', role: 'banca' },
    ];

    it('capitán, con convocatoria y asistencia guardada: forma exacta', () => {
      const view = toAttendanceView({
        teamId: 't1',
        members,
        callup,
        rows: [
          { userId: 'cap', attended: true },
          { userId: 'u-z', attended: false },
        ],
        viewerId: 'cap',
      });
      expect(view).toEqual({
        teamId: 't1',
        canEdit: true,
        saved: true,
        players: [
          { userId: 'cap', name: 'Camila', role: 'titular', attended: true },
          { userId: 'u-z', name: 'Zoe', role: 'titular', attended: false },
          { userId: 'u-n', name: 'Nico', role: 'banca', attended: null },
        ],
        counts: { attended: 1, missed: 1 },
      });
      expect(Object.keys(view)).toEqual(['teamId', 'canEdit', 'saved', 'players', 'counts']);
    });

    it('jugador: misma lista en solo lectura (canEdit false)', () => {
      const view = toAttendanceView({ teamId: 't1', members, callup, rows: [{ userId: 'u-n', attended: true }], viewerId: 'u-n' });
      expect(view.canEdit).toBe(false);
      expect(view.saved).toBe(true);
      expect(view.counts).toEqual({ attended: 1, missed: 0 });
    });

    it('sin nada guardado: saved false, todo sin marcar y contadores en cero', () => {
      const view = toAttendanceView({ teamId: 't1', members, callup: [], rows: [], viewerId: 'cap' });
      expect(view.saved).toBe(false);
      expect(view.players.every((player) => player.attended === null && player.role === null)).toBe(true);
      expect(view.players).toHaveLength(5);
      expect(view.counts).toEqual({ attended: 0, missed: 0 });
    });

    it('una marca de alguien fuera de la lista (no convocado o ex miembro) no aparece ni cuenta', () => {
      const view = toAttendanceView({
        teamId: 't1',
        members,
        callup,
        rows: [
          { userId: 'u-a', attended: true }, // miembro, pero no convocado
          { userId: 'ex', attended: true },
        ],
        viewerId: 'cap',
      });
      expect(view.saved).toBe(false);
      expect(view.counts).toEqual({ attended: 0, missed: 0 });
      expect(JSON.stringify(view)).not.toContain('"ex"');
      expect(JSON.stringify(view)).not.toContain('"u-a"');
    });

    it('quien consulta sin estar en el plantel (no debería pasar): no edita', () => {
      expect(toAttendanceView({ teamId: 't1', members, callup, rows: [], viewerId: 'ajeno' }).canEdit).toBe(false);
    });
  });
});
