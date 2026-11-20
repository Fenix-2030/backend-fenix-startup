/**
 * SCRUM-170 · Filtro de palabras ofensivas del Muro (moderación preventiva,
 * decisión del dueño 2026-11-12). Lo usan publicaciones y comentarios.
 *
 * Cómo decide:
 * 1. Normaliza el texto: NFKD (quita tildes y formas "fullwidth"), minúsculas,
 *    sin caracteres invisibles, leet (4→a 3→e 1→i 0→o 5→s 7→t @→a $→s) y k→c.
 * 2. Corta en palabras por cualquier carácter que no sea letra. Una racha de
 *    letras sueltas ("p.u.t.a", "c t m") se une en una sola palabra y, como
 *    ahí no hay límites fiables, se busca también por subcadena.
 * 3. Colapsa letras repetidas ("puuuta" → "puta"); la lista se compara también
 *    colapsada, así "gilipollas" sigue funcionando.
 * 4. Compara por PALABRA COMPLETA (también sin la "s"/"es" final del plural)
 *    contra la lista, y busca frases de varias palabras ("saco wea").
 *    Por eso "computadora", "disputa" o "Putaendo" no gatillan nada.
 *
 * "weón"/"weon" a secas NO está en la lista: es coloquial (decisión del dueño).
 * La lista vive solo en el código (no en Jira, la base ni el PR). No se
 * devuelve qué palabra gatilló el bloqueo.
 */

/** Palabras sueltas (se escriben ya normalizadas: sin tildes, minúsculas). */
const BLOCKED_WORDS: readonly string[] = [
  // Garabatos e insultos de Chile
  'conchetumare', 'conchetumadre', 'conchatumare', 'conchatumadre', 'conchesumare',
  'conchesumadre', 'conchasumare', 'conchasumadre', 'conchetumaire', 'ctm', 'ctmre',
  'csm', 'ptm', 'culiao', 'culiado', 'culiada', 'culia', 'ql', 'aweonao', 'aweonado',
  'aweona', 'aweonada', 'ahueonao', 'ahueonado', 'ahuevonao', 'ahuevonado',
  'sacowea', 'sacoweas', 'sacohuea', 'chupalo', 'chupala', 'chupame', 'maraco',
  'hijueputa', 'hijoeputa', 'hijodeputa', 'hdp', 'hdlgp', 'comemierda',
  // Español general
  'puta', 'puto', 'putita', 'putito', 'puton', 'putona', 'gilipollas', 'cabron', 'cabrona',
  'malparido', 'malparida', 'subnormal', 'mongolico', 'mongolica',
  // Homofóbicos
  'maricon', 'maricona', 'marica', 'mariconazo', 'fleto', 'colipato', 'joto',
  // Racistas y xenófobos
  'sudaca', 'veneco', 'veneca', 'negrata', 'nigger', 'nigga',
];

/** Frases de varias palabras (cada palabra se normaliza igual que el texto). */
const BLOCKED_PHRASES: readonly string[] = [
  'concha de tu madre', 'concha tu madre', 'concha su madre', 'concha e tu madre',
  'chucha de tu madre', 'saco de wea', 'saco wea', 'saco e wea', 'saco de huea', 'saco huea',
  'pedazo de mierda', 'eres una mierda', 'son una mierda', 'come mierda',
  'negro de mierda', 'indio de mierda', 'chupa el pico', 'chupame el pico', 'chupa la corneta',
];

const LEET: Readonly<Record<string, string>> = {
  '4': 'a',
  '@': 'a',
  '3': 'e',
  '1': 'i',
  '0': 'o',
  '5': 's',
  $: 's',
  '7': 't',
  k: 'c',
};

const INVISIBLE_CHARS = /[­​-‏⁠﻿]/g;
const COMBINING_MARKS = /[̀-ͯ]/g;
const LEET_CHARS = /[4@3105$7k]/g;
const NON_LETTERS = /[^a-z]+/;

function collapseRepeats(word: string): string {
  return word.replace(/(.)\1+/g, '$1');
}

interface Tokens {
  words: string[];
  /** Palabras armadas con letras sueltas ("p.u.t.a"): ahí se busca también por subcadena. */
  spelled: string[];
}

function tokenize(text: string): Tokens {
  const cleaned = text
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace(INVISIBLE_CHARS, '')
    .replace(LEET_CHARS, (ch) => LEET[ch]);
  const raw = cleaned.split(NON_LETTERS).filter((word) => word.length > 0);

  const words: string[] = [];
  const spelled: string[] = [];
  let letters = '';
  const flushLetters = (): void => {
    if (letters.length > 0) {
      words.push(collapseRepeats(letters));
      if (letters.length > 1) {
        spelled.push(collapseRepeats(letters));
      }
      letters = '';
    }
  };
  for (const word of raw) {
    if (word.length === 1) {
      letters += word;
    } else {
      flushLetters();
      words.push(collapseRepeats(word));
    }
  }
  flushLetters();
  return { words, spelled };
}

/** Texto → palabras normalizadas (ver encabezado). Exportado para tests. */
export function normalizeWords(text: string): string[] {
  return tokenize(text).words;
}

const WORD_SET: ReadonlySet<string> = new Set(BLOCKED_WORDS.map(collapseRepeats));
/** En lo deletreado se buscan las palabras de 3+ letras (evita "ql" dentro de cualquier racha). */
const SPELLED_TARGETS: readonly string[] = [...WORD_SET].filter((word) => word.length >= 3);
const PHRASES: readonly string[][] = BLOCKED_PHRASES.map((phrase) => normalizeWords(phrase));

/** La palabra y sus formas sin plural ("putas" → "puta", "maricones" → "maricon"). */
function forms(word: string): string[] {
  const out = [word];
  if (word.length > 3 && word.endsWith('es')) {
    out.push(word.slice(0, -2));
  }
  if (word.length > 2 && word.endsWith('s')) {
    out.push(word.slice(0, -1));
  }
  return out;
}

function matchesWord(word: string, target: string): boolean {
  return forms(word).includes(target);
}

function containsPhrase(words: string[], phrase: string[]): boolean {
  for (let start = 0; start + phrase.length <= words.length; start += 1) {
    if (phrase.every((target, offset) => matchesWord(words[start + offset], target))) {
      return true;
    }
  }
  return false;
}

/** true si el texto contiene alguna palabra o frase bloqueada. */
export function containsOffensiveContent(text: string): boolean {
  const { words, spelled } = tokenize(text);
  if (words.some((word) => forms(word).some((form) => WORD_SET.has(form)))) {
    return true;
  }
  // "p u t a c t m": en lo deletreado letra a letra no hay límites de palabra fiables.
  if (spelled.some((run) => SPELLED_TARGETS.some((target) => run.includes(target)))) {
    return true;
  }
  return PHRASES.some((phrase) => containsPhrase(words, phrase));
}
