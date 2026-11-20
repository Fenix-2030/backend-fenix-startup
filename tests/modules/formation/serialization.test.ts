import { toFormationView } from '../../../src/modules/formation/serialization';

describe('pizarra táctica — serialización (SCRUM-203)', () => {
  it('agrega índice y puesto, y quien ya no es miembro sale como cupo libre', () => {
    const view = toFormationView(
      {
        format: 'f5',
        base: '2-2',
        slots: [
          { x: 6, y: 50, userId: 'cap' },
          { x: 25, y: 30, userId: 'gone' },
          { x: 25, y: 70, userId: null },
          { x: 60, y: 30, userId: null },
          { x: 60, y: 70, userId: null },
        ],
        updatedAt: new Date('2026-11-20T21:00:00.000Z'),
      },
      new Set(['cap']),
    );
    expect(view).toEqual({
      format: 'f5',
      base: '2-2',
      slots: [
        { index: 0, pos: 'ARQ', x: 6, y: 50, userId: 'cap' },
        { index: 1, pos: 'DEF', x: 25, y: 30, userId: null },
        { index: 2, pos: 'DEF', x: 25, y: 70, userId: null },
        { index: 3, pos: 'DEL', x: 60, y: 30, userId: null },
        { index: 4, pos: 'DEL', x: 60, y: 70, userId: null },
      ],
      updatedAt: '2026-11-20T21:00:00.000Z',
    });
  });
});
