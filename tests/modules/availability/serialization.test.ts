import { allCells, type AvailabilityCell } from '../../../src/modules/availability/rules';
import {
  toMyAvailabilityView,
  toTeamAvailabilityView,
  type TeamAvailabilityMemberSource,
} from '../../../src/modules/availability/serialization';

/**
 * SCRUM-224 · Shapes del contrato de gestión deportiva §3 y regla de
 * privacidad: `members` (solo `userId` y `name`) únicamente para el capitán.
 */
describe('disponibilidad — serialización (SCRUM-224)', () => {
  describe('toMyAvailabilityView', () => {
    it('nunca la guardó → { slots: [], updatedAt: null }', () => {
      expect(toMyAvailabilityView([], null)).toEqual({ slots: [], updatedAt: null });
    });

    it('ordena las casillas y serializa la fecha en ISO 8601 UTC', () => {
      const view = toMyAvailabilityView(
        [
          { day: 7, slot: 'manana' },
          { day: 2, slot: 'noche' },
          { day: 2, slot: 'manana' },
        ],
        new Date('2026-11-18T22:30:15.123-03:00'),
      );
      expect(view).toEqual({
        slots: [
          { day: 2, slot: 'manana' },
          { day: 2, slot: 'noche' },
          { day: 7, slot: 'manana' },
        ],
        updatedAt: '2026-11-19T01:30:15.123Z',
      });
    });

    it('guardó vacío → slots [] con fecha (no null)', () => {
      expect(toMyAvailabilityView([], new Date('2026-11-18T12:00:00.000Z'))).toEqual({
        slots: [],
        updatedAt: '2026-11-18T12:00:00.000Z',
      });
    });

    it('allowlist: solo day y slot aunque la fuente traiga más campos', () => {
      const dirty = [{ day: 1, slot: 'manana', userId: 'u1', email: 'x@fenix.app' }] as unknown as AvailabilityCell[];
      expect(toMyAvailabilityView(dirty, null).slots).toEqual([{ day: 1, slot: 'manana' }]);
    });
  });

  describe('toTeamAvailabilityView', () => {
    const members: TeamAvailabilityMemberSource[] = [
      {
        userId: 'u-cap',
        name: 'Carla',
        answered: true,
        slots: [
          { day: 6, slot: 'tarde' },
          { day: 1, slot: 'manana' },
        ],
      },
      { userId: 'u-ped', name: 'Pedro', answered: true, slots: [{ day: 6, slot: 'tarde' }] },
      { userId: 'u-vac', name: 'Vale', answered: true, slots: [] },
      { userId: 'u-nun', name: 'Nico', answered: false, slots: [] },
    ];

    it('capitán: 21 casillas en orden, conteos y quiénes en el orden recibido', () => {
      const view = toTeamAvailabilityView(members, { includeMembers: true });

      expect(view.membersTotal).toBe(4);
      expect(view.membersAnswered).toBe(3); // guardar vacío cuenta; nunca guardar, no
      expect(view.slots.map((cell) => ({ day: cell.day, slot: cell.slot }))).toEqual(allCells());
      expect(view.slots[0]).toEqual({ day: 1, slot: 'manana', count: 1, members: [{ userId: 'u-cap', name: 'Carla' }] });
      expect(view.slots.find((cell) => cell.day === 6 && cell.slot === 'tarde')).toEqual({
        day: 6,
        slot: 'tarde',
        count: 2,
        members: [
          { userId: 'u-cap', name: 'Carla' },
          { userId: 'u-ped', name: 'Pedro' },
        ],
      });
      expect(view.slots.filter((cell) => cell.count === 0)).toHaveLength(19);
      expect(view.slots.filter((cell) => cell.count === 0).every((cell) => Array.isArray(cell.members))).toBe(true);
    });

    it('jugador: mismos conteos, `members: null` en las 21 y ningún nombre ni id en la respuesta', () => {
      const asCaptain = toTeamAvailabilityView(members, { includeMembers: true });
      const view = toTeamAvailabilityView(members, { includeMembers: false });

      expect(view.membersTotal).toBe(4);
      expect(view.membersAnswered).toBe(3);
      expect(view.slots).toHaveLength(21);
      expect(view.slots.every((cell) => cell.members === null)).toBe(true);
      expect(view.slots.map((cell) => cell.count)).toEqual(asCaptain.slots.map((cell) => cell.count));
      const text = JSON.stringify(view);
      for (const member of members) {
        expect(text).not.toContain(member.userId);
        expect(text).not.toContain(member.name);
      }
    });

    it('allowlist: de cada persona solo userId y name, aunque la fuente traiga correo, rol u otros campos', () => {
      const dirty = [
        {
          userId: 'u1',
          name: 'Ana',
          answered: true,
          slots: [{ day: 3, slot: 'noche' }],
          email: 'ana@fenix.app',
          role: 'capitan',
          passwordHash: 'hash',
        },
      ] as unknown as TeamAvailabilityMemberSource[];

      const view = toTeamAvailabilityView(dirty, { includeMembers: true });

      const cell = view.slots.find((slot) => slot.count === 1);
      expect(cell?.members).toEqual([{ userId: 'u1', name: 'Ana' }]);
      const text = JSON.stringify(view);
      expect(text).not.toContain('@');
      expect(text).not.toContain('capitan');
      expect(text).not.toContain('hash');
      expect(Object.keys(view).sort()).toEqual(['membersAnswered', 'membersTotal', 'slots']);
    });

    it('sin miembros → totales en cero y las 21 casillas igual', () => {
      const view = toTeamAvailabilityView([], { includeMembers: true });
      expect(view).toEqual({
        membersTotal: 0,
        membersAnswered: 0,
        slots: allCells().map((cell) => ({ ...cell, count: 0, members: [] })),
      });
    });

    it('una casilla repetida de la misma persona no se cuenta dos veces', () => {
      const view = toTeamAvailabilityView(
        [
          {
            userId: 'u1',
            name: 'Ana',
            answered: true,
            slots: [
              { day: 2, slot: 'tarde' },
              { day: 2, slot: 'tarde' },
            ],
          },
        ],
        { includeMembers: true },
      );
      expect(view.slots.find((cell) => cell.day === 2 && cell.slot === 'tarde')?.count).toBe(1);
    });

    it('las listas de cada casilla son independientes entre sí', () => {
      const view = toTeamAvailabilityView(members, { includeMembers: true });
      expect(view.slots[1].members).not.toBe(view.slots[2].members);
    });
  });
});
