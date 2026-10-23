import { RATE_LIMIT_MESSAGE } from '../../src/modules/auth/routes';
import { COMUNAS_COUNT_ERROR } from '../../src/modules/comunas/validation';
import { SELF_PROPOSAL_MESSAGE } from '../../src/modules/matches/service';
import { TEAM_IDS_REMOVED_ERROR } from '../../src/modules/matches/validation';
import {
  CANNOT_REMOVE_CAPTAIN_MESSAGE,
  CAPTAIN_ONLY_BY_TRANSFER_MESSAGE,
  CAPTAIN_SELF_MESSAGE,
  CAPTAIN_TRANSFER_CONFLICT_MESSAGE,
  TEAM_HAS_UPCOMING_MATCHES_MESSAGE,
} from '../../src/modules/teams/service';
import { EMPTY_UPDATE_ERROR as TEAM_EMPTY_UPDATE_ERROR } from '../../src/modules/teams/validation';
import { COMUNA_REQUIRED_ERROR, EMPTY_UPDATE_ERROR as VENUE_EMPTY_UPDATE_ERROR } from '../../src/modules/venues/validation';
import { SERVICE_BUSY_MESSAGE } from '../../src/utils/prismaErrors';

/**
 * SCRUM-49: la app apunta a Santiago de Chile → los mensajes de la API usan
 * "tú" (no voseo). Se fija el texto EXACTO una sola vez acá; el resto de los
 * tests importa las constantes.
 */
const EXPECTED: Array<[string, string, string]> = [
  ['CAPTAIN_SELF_MESSAGE', CAPTAIN_SELF_MESSAGE, 'Transfiere la capitanía o elimina el equipo'],
  [
    'CAPTAIN_TRANSFER_CONFLICT_MESSAGE',
    CAPTAIN_TRANSFER_CONFLICT_MESSAGE,
    'Otra transferencia de capitanía está en curso; recarga e intenta de nuevo',
  ],
  [
    'CAPTAIN_ONLY_BY_TRANSFER_MESSAGE',
    CAPTAIN_ONLY_BY_TRANSFER_MESSAGE,
    'La capitanía solo cambia por transferencia: promueve a otro miembro a capitán',
  ],
  [
    'CANNOT_REMOVE_CAPTAIN_MESSAGE',
    CANNOT_REMOVE_CAPTAIN_MESSAGE,
    'No se puede quitar al capitán del equipo; recarga e intenta de nuevo',
  ],
  [
    'TEAM_HAS_UPCOMING_MATCHES_MESSAGE',
    TEAM_HAS_UPCOMING_MATCHES_MESSAGE,
    'El equipo tiene partidos confirmados próximos. Cancélalos (o pídele al organizador que los cancele) antes de archivarlo.',
  ],
  ['teams EMPTY_UPDATE_ERROR', TEAM_EMPTY_UPDATE_ERROR, 'Debes enviar al menos un campo para actualizar'],
  ['venues EMPTY_UPDATE_ERROR', VENUE_EMPTY_UPDATE_ERROR, 'Debes enviar al menos un campo para actualizar'],
  ['RATE_LIMIT_MESSAGE', RATE_LIMIT_MESSAGE, 'Demasiados intentos, intenta de nuevo en un minuto'],
  ['TEAM_IDS_REMOVED_ERROR', TEAM_IDS_REMOVED_ERROR, 'teamIds ya no se acepta: usa proposerTeamId y rivalTeamId'],
  ['SELF_PROPOSAL_MESSAGE', SELF_PROPOSAL_MESSAGE, 'No puedes proponer un partido a un equipo que capitaneas'],
  ['COMUNAS_COUNT_ERROR', COMUNAS_COUNT_ERROR, 'Elige entre 1 y 5 comunas'],
  ['COMUNA_REQUIRED_ERROR', COMUNA_REQUIRED_ERROR, 'Elige la comuna de la cancha'],
  ['SERVICE_BUSY_MESSAGE', SERVICE_BUSY_MESSAGE, 'Servicio ocupado, intenta de nuevo en unos segundos'],
];

/** Formas de voseo que no deben volver a aparecer en los mensajes. */
const VOSEO = /(?<!\p{L})(Transferí|eliminá|recargá|intentá|reintentá|promové|pedile|Debés|usá|podés|capitaneás|Elegí|generá)(?!\p{L})/u;

describe('Mensajes de la API en tú (SCRUM-49)', () => {
  it.each(EXPECTED)('%s tiene el texto acordado', (_name, actual, expected) => {
    expect(actual).toBe(expected);
  });

  it.each(EXPECTED)('%s no usa voseo', (_name, actual) => {
    expect(actual).not.toMatch(VOSEO);
  });
});
