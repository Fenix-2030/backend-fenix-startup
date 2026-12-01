import { ApiError } from '../../utils/httpError';

export const TEAM_MAX_MEMBERS = 40;
export const TEAM_FULL_CODE = 'TEAM_FULL';
export const TEAM_FULL_MESSAGE = 'El equipo ya completó sus cupos';

export function teamFullError(field: string): ApiError {
  return new ApiError(409, TEAM_FULL_MESSAGE, [{ field, code: TEAM_FULL_CODE, message: TEAM_FULL_MESSAGE }]);
}
