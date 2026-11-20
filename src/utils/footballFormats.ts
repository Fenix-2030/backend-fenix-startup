/**
 * SCRUM-231 (follow-up 9) · Formatos de fútbol (5, 7 u 11). Los usan el formato del equipo
 * (SCRUM-220) y el precio de la cancha por formato (SCRUM-222); antes cada módulo tenía su copia.
 */
export type FootballFormat = 'f5' | 'f7' | 'f11';
export const FOOTBALL_FORMATS: readonly FootballFormat[] = ['f5', 'f7', 'f11'];
export const FOOTBALL_FORMAT_ERROR = 'El formato debe ser "f5", "f7" o "f11"';

export function isFootballFormat(value: unknown): value is FootballFormat {
  return typeof value === 'string' && (FOOTBALL_FORMATS as readonly string[]).includes(value);
}
