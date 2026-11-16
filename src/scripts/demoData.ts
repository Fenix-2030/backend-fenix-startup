/**
 * SCRUM-189 · Datos de demo para el entorno de prueba (lo usa seedDemo.ts).
 * Solo datos: nada de conexión ni secretos. Las referencias entre entidades van
 * por índice/clave local; el seed las resuelve a ids reales.
 *
 * Claves naturales (cómo el seed reconoce lo que ya creó):
 *   usuario  → email `@demo.fenix.invalid` (dominio reservado, no enrutable)
 *   equipo   → name con prefijo `[Demo]` + capitán demo
 *   cancha   → name con prefijo `[Demo]` + dueño demo
 *   partido  → cancha + startAt + owner demo (startAt determinístico por semana)
 *   post     → autor demo + body · comentario → post + autor + body
 *   membresías, comunas, lados y "¡Vamos!" → su PK compuesta
 */
export const DEMO_EMAIL_DOMAIN = 'demo.fenix.invalid';
export const DEMO_NAME_PREFIX = '[Demo] ';

export interface DemoUser {
  key: string;
  nombre: string;
  comunas: string[];
}

export const DEMO_USERS: readonly DemoUser[] = [
  { key: 'catalina.rojas', nombre: 'Catalina Rojas', comunas: ['nunoa', 'providencia'] },
  { key: 'matias.soto', nombre: 'Matías Soto', comunas: ['san-miguel', 'nunoa'] },
  { key: 'javiera.munoz', nombre: 'Javiera Muñoz', comunas: ['providencia'] },
  { key: 'diego.fuentes', nombre: 'Diego Fuentes', comunas: ['la-florida', 'providencia'] },
  { key: 'valentina.perez', nombre: 'Valentina Pérez', comunas: ['nunoa', 'san-miguel'] },
  { key: 'benjamin.araya', nombre: 'Benjamín Araya', comunas: ['providencia', 'la-florida'] },
];

export const demoEmail = (key: string): string => `${key}@${DEMO_EMAIL_DOMAIN}`;

export interface DemoTeam {
  key: string;
  name: string;
  sport: 'futbol' | 'basquetbol';
  captain: string;
  players: string[];
  comunas: string[];
}

export const DEMO_TEAMS: readonly DemoTeam[] = [
  { key: 'leones', name: 'Leones de Ñuñoa', sport: 'futbol', captain: 'catalina.rojas', players: ['valentina.perez', 'benjamin.araya', 'diego.fuentes'], comunas: ['nunoa'] },
  { key: 'halcones', name: 'Halcones de San Miguel', sport: 'futbol', captain: 'matias.soto', players: ['valentina.perez', 'benjamin.araya', 'javiera.munoz'], comunas: ['san-miguel'] },
  { key: 'condores', name: 'Cóndores de Providencia', sport: 'futbol', captain: 'javiera.munoz', players: ['diego.fuentes', 'valentina.perez', 'benjamin.araya'], comunas: ['providencia'] },
  { key: 'pumas', name: 'Pumas de La Florida', sport: 'basquetbol', captain: 'diego.fuentes', players: ['catalina.rojas', 'matias.soto', 'javiera.munoz'], comunas: ['la-florida'] },
];

export interface DemoVenue {
  key: string;
  name: string;
  sports: string[];
  address: string;
  comunaId: string;
  owner: string;
}

export const DEMO_VENUES: readonly DemoVenue[] = [
  { key: 'nunoa', name: 'Complejo Deportivo Ñuñoa', sports: ['futbol'], address: 'Av. Irarrázaval 3500', comunaId: 'nunoa', owner: 'valentina.perez' },
  { key: 'sanmiguel', name: 'Canchas San Miguel', sports: ['futbol'], address: 'Gran Avenida 5200', comunaId: 'san-miguel', owner: 'valentina.perez' },
  { key: 'providencia', name: 'Club Providencia', sports: ['futbol', 'basquetbol'], address: 'Av. Pocuro 2100', comunaId: 'providencia', owner: 'benjamin.araya' },
  { key: 'laflorida', name: 'Gimnasio La Florida', sports: ['basquetbol'], address: 'Av. Vicuña Mackenna 7100', comunaId: 'la-florida', owner: 'benjamin.araya' },
];

/**
 * Partidos. `day` = días desde el lunes 00:00 (Chile) de la semana en curso;
 * `minute` = minuto del día en Chile. Futuros (day ≥ 7): por el servicio de
 * partidos. Pasados y cancelados: Prisma directo (el servicio exige futuro).
 * `cancel.hoursBefore` = cuánto antes del inicio se canceló; `late` sale del
 * criterio de 24 h del servicio (solo un confirmado cancelado con < 24 h).
 * Confirmados de una misma cancha en bloques disjuntos (contiguos valen).
 */
export interface DemoMatch {
  venue: string;
  proposer: string;
  rival: string;
  day: number;
  minute: number;
  durationMin: 60 | 90 | 120;
  status: 'propuesto' | 'confirmado' | 'cancelado';
  cancel?: { from: 'propuesto' | 'confirmado'; by: 'proposer' | 'rival'; hoursBefore: number };
}

export const DEMO_MATCHES: readonly DemoMatch[] = [
  // Semana pasada
  { venue: 'nunoa', proposer: 'leones', rival: 'condores', day: -4, minute: 19 * 60, durationMin: 90, status: 'confirmado' },
  { venue: 'sanmiguel', proposer: 'halcones', rival: 'leones', day: -2, minute: 11 * 60, durationMin: 60, status: 'confirmado' },
  { venue: 'nunoa', proposer: 'halcones', rival: 'condores', day: -3, minute: 20 * 60 + 30, durationMin: 60, status: 'cancelado', cancel: { from: 'propuesto', by: 'proposer', hoursBefore: 48 } },
  { venue: 'providencia', proposer: 'condores', rival: 'halcones', day: -1, minute: 18 * 60, durationMin: 60, status: 'cancelado', cancel: { from: 'confirmado', by: 'rival', hoursBefore: 3 } },
  // Próxima semana
  { venue: 'sanmiguel', proposer: 'leones', rival: 'halcones', day: 8, minute: 19 * 60, durationMin: 60, status: 'cancelado', cancel: { from: 'confirmado', by: 'proposer', hoursBefore: 216 } },
  { venue: 'nunoa', proposer: 'leones', rival: 'halcones', day: 9, minute: 20 * 60, durationMin: 90, status: 'propuesto' },
  { venue: 'sanmiguel', proposer: 'halcones', rival: 'condores', day: 10, minute: 21 * 60, durationMin: 60, status: 'confirmado' },
  { venue: 'providencia', proposer: 'condores', rival: 'leones', day: 12, minute: 10 * 60, durationMin: 120, status: 'confirmado' },
  { venue: 'providencia', proposer: 'condores', rival: 'halcones', day: 12, minute: 12 * 60, durationMin: 60, status: 'confirmado' },
];

export interface DemoPost {
  author: string;
  audience: { type: 'comuna'; comunaId: string } | { type: 'team'; team: string };
  body: string;
}

export const DEMO_POSTS: readonly DemoPost[] = [
  { author: 'catalina.rojas', audience: { type: 'comuna', comunaId: 'nunoa' }, body: '¡Buscamos rival para el miércoles en la noche en Ñuñoa! Somos los Leones, nivel intermedio y buena onda. ¿Quién se anima?' },
  { author: 'matias.soto', audience: { type: 'team', team: 'halcones' }, body: 'Equipo: el sábado a las 11 jugamos contra los Leones. Lleguen 15 minutos antes para calentar. ¡Vamos, Halcones!' },
  { author: 'javiera.munoz', audience: { type: 'comuna', comunaId: 'providencia' }, body: 'Partidazo el jueves. Gracias a los rivales por el juego limpio; la revancha cuando quieran.' },
  { author: 'diego.fuentes', audience: { type: 'comuna', comunaId: 'la-florida' }, body: '¿Alguien juega básquetbol en La Florida? Armamos un 3x3 los domingos en la mañana.' },
  { author: 'valentina.perez', audience: { type: 'comuna', comunaId: 'nunoa' }, body: 'En el Complejo Deportivo Ñuñoa cambiamos el pasto sintético. Quedan horarios los jueves desde las 19:00.' },
  { author: 'benjamin.araya', audience: { type: 'comuna', comunaId: 'providencia' }, body: 'Dato: en el Club Providencia hay estacionamiento para bicicletas. ¡Vénganse pedaleando!' },
  { author: 'catalina.rojas', audience: { type: 'team', team: 'leones' }, body: 'Leones, esta semana entrenamos el martes a las 20:00. Traigan peto rojo y harta agua.' },
  { author: 'javiera.munoz', audience: { type: 'team', team: 'condores' }, body: 'Cóndores: el sábado tenemos doble jornada en el Club Providencia. ¡Nos vemos en la cancha!' },
  { author: 'matias.soto', audience: { type: 'comuna', comunaId: 'san-miguel' }, body: 'Se nos cayó el partido del viernes, pero volvemos con todo. ¿Quién tiene cancha libre en San Miguel?' },
  { author: 'valentina.perez', audience: { type: 'comuna', comunaId: 'san-miguel' }, body: 'Consejo de la semana: estirar antes y después del partido evita lesiones. ¡Cuídense, cracks!' },
];

/** Comentarios: `post` = índice en DEMO_POSTS. */
export const DEMO_COMMENTS: readonly { post: number; author: string; body: string }[] = [
  { post: 0, author: 'javiera.munoz', body: '¡Nosotros nos anotamos! Conversemos por acá para cuadrar la hora.' },
  { post: 0, author: 'benjamin.araya', body: 'Si necesitan cancha, en Ñuñoa queda libre a las 20:00.' },
  { post: 1, author: 'valentina.perez', body: 'Ahí estaré, yo llevo los balones.' },
  { post: 2, author: 'catalina.rojas', body: 'Buen partido, Cóndores. La próxima va por nosotros.' },
  { post: 3, author: 'matias.soto', body: '¡Me sumo! Juego de base.' },
  { post: 4, author: 'catalina.rojas', body: '¿Tienen camarines? Pregunto por el equipo.' },
  { post: 4, author: 'valentina.perez', body: 'Sí, camarines y duchas con agua caliente.' },
  { post: 6, author: 'diego.fuentes', body: '¡Confirmado, ahí estoy!' },
  { post: 7, author: 'valentina.perez', body: '¡Vamos, Cóndores!' },
  { post: 8, author: 'javiera.munoz', body: 'En el Club Providencia hay horarios el lunes, pregunten no más.' },
];

/** "¡Vamos!" por post: los dos usuarios siguientes al autor (rotación fija) → 20 en total. */
export function demoCheerers(postIndex: number): string[] {
  const authorPos = DEMO_USERS.findIndex((u) => u.key === DEMO_POSTS[postIndex].author);
  return [1, 2].map((step) => DEMO_USERS[(authorPos + step) % DEMO_USERS.length].key);
}
