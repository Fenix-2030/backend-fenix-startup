import { containsOffensiveContent, normalizeWords } from '../../../src/modules/posts/profanity';

/** SCRUM-170 AC3: filtro de palabras ofensivas por palabra completa tras normalizar. */
describe('profanity (SCRUM-170)', () => {
  describe('normalizeWords', () => {
    it('minúsculas, sin tildes, leet, k→c y letras repetidas colapsadas', () => {
      expect(normalizeWords('ÁRBOL Ñuñoa p4rtid0 kancha gooool')).toEqual(['arbol', 'nunoa', 'partido', 'cancha', 'gol']);
    });

    it('une rachas de letras sueltas separadas por puntos, guiones o espacios', () => {
      expect(normalizeWords('hola p.u.t.a chao c t m')).toEqual(['hola', 'puta', 'chao', 'ctm']);
      expect(normalizeWords('p.u.t.a c t m')).toEqual(['putactm']);
      expect(normalizeWords('p-u-t-o')).toEqual(['puto']);
    });

    it('quita caracteres invisibles y formas fullwidth', () => {
      expect(normalizeWords('pu​ta')).toEqual(['puta']);
      expect(normalizeWords('ｐｕｔａ')).toEqual(['puta']);
    });

    it('texto vacío o solo símbolos → sin palabras', () => {
      expect(normalizeWords('')).toEqual([]);
      expect(normalizeWords('!!! ¿¿ ??')).toEqual([]);
    });
  });

  describe('bloquea', () => {
    it.each([
      'puta',
      'PUTA',
      'Púta',
      'put4',
      'puuuuuta',
      'p.u.t.a',
      'eres un puto',
      'hijo de puta',
      'hijueputa',
      'putas',
      'maricón',
      'MARICONES',
      'm4r1c0n',
      'culiao',
      'weón culiaoooo',
      'weon ql',
      'kuliao',
      'aweonao',
      'ahueonao',
      'conchetumare',
      'CTM',
      'c t m',
      'p u t a c t m',
      'weon q l',
      'h.i.j.o.d.e.p.u.t.a',
      'c.s.m',
      'saco de wea',
      'eres un saco wea',
      'saco de weas',
      'concha de tu madre',
      'pedazo de mierda',
      'eres una mierda',
      'gilipollas',
      'cabrón',
      'sudaca',
      'veneco',
      'negro de mierda',
      'fleto',
      'pu​ta',
    ])('"%s"', (text) => {
      expect(containsOffensiveContent(text)).toBe(true);
    });
  });

  describe('no bloquea (sin falsos positivos por subcadena)', () => {
    it.each([
      'Traigan la computadora',
      'Qué disputa más buena',
      'Jugamos en Putaendo',
      'El diputado vino al partido',
      'Cuida tu reputación',
      'Vamos weón, se puede',
      'weon',
      'wn ganamos',
      'Qué mierda de lluvia',
      'A las 7 y pico en la cancha',
      'Ganamos 5 a 3',
      'conos para el entrenamiento',
      'El saco de balones está en la bodega',
      '¡Vamos Fénix!',
      'a y o',
    ])('"%s"', (text) => {
      expect(containsOffensiveContent(text)).toBe(false);
    });
  });
});
