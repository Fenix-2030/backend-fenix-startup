import {
  SPORTS,
  ROLES,
  validateAddMember,
  validateChangeRole,
  validateCreateTeam,
  validateUpdateTeam,
  EMPTY_UPDATE_ERROR,
} from '../../../src/modules/teams/validation';

describe('teams/validation (SCRUM-15, AC-12 — enums wire exactos)', () => {
  describe('validateCreateTeam', () => {
    it('acepta name, sport y logoUrl válidos', () => {
      const result = validateCreateTeam({
        name: '  Los Pumas  ',
        sport: 'futbol',
        logoUrl: 'https://cdn.fenix.app/logo.png',
      });
      expect(result.errors).toEqual([]);
      expect(result.value).toEqual({
        name: 'Los Pumas',
        sport: 'futbol',
        logoUrl: 'https://cdn.fenix.app/logo.png',
      });
    });

    it('logoUrl undefined o null → null', () => {
      expect(validateCreateTeam({ name: 'A', sport: 'futbol' }).value?.logoUrl).toBeNull();
      expect(
        validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: null }).value?.logoUrl,
      ).toBeNull();
    });

    it('enum sport: acepta EXACTAMENTE futbol|basquetbol|otro', () => {
      expect(SPORTS).toEqual(['futbol', 'basquetbol', 'otro']);
      for (const sport of SPORTS) {
        expect(validateCreateTeam({ name: 'A', sport }).value?.sport).toBe(sport);
      }
      for (const sport of ['tenis', 'FUTBOL', 'Basquetbol', '', 42, null]) {
        expect(validateCreateTeam({ name: 'A', sport }).value).toBeNull();
      }
    });

    it('name: entre 1 y 60 caracteres tras trim', () => {
      expect(validateCreateTeam({ name: 'a', sport: 'futbol' }).value?.name).toBe('a');
      expect(validateCreateTeam({ name: 'a'.repeat(60), sport: 'futbol' }).value).not.toBeNull();
      expect(validateCreateTeam({ name: '', sport: 'futbol' }).value).toBeNull();
      expect(validateCreateTeam({ name: '   ', sport: 'futbol' }).value).toBeNull();
      expect(validateCreateTeam({ name: 'a'.repeat(61), sport: 'futbol' }).value).toBeNull();
    });

    it('logoUrl: solo http/https, ≤2048, string', () => {
      expect(validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: 'http://a.co/x.png' }).value).not.toBeNull();
      expect(validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: 'https://a.co/x.png' }).value).not.toBeNull();
      expect(validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: 'ftp://a.co/x.png' }).value).toBeNull();
      expect(validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: 'not-a-url' }).value).toBeNull();
      expect(validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: '' }).value).toBeNull();
      expect(
        validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: `https://a.co/${'x'.repeat(2048)}` }).value,
      ).toBeNull();
      expect(validateCreateTeam({ name: 'A', sport: 'futbol', logoUrl: 123 }).value).toBeNull();
    });

    it('acumula TODOS los errores de campo', () => {
      const result = validateCreateTeam({ name: '', sport: 'tenis' });
      expect(result.value).toBeNull();
      expect(result.errors.map((e) => e.field).sort()).toEqual(['name', 'sport']);
    });
  });

  describe('validateUpdateTeam', () => {
    it('acepta patch parcial con ≥1 campo y logoUrl null', () => {
      expect(validateUpdateTeam({ name: 'Nuevo' }).value).toEqual({ name: 'Nuevo' });
      expect(validateUpdateTeam({ sport: 'basquetbol' }).value).toEqual({ sport: 'basquetbol' });
      expect(validateUpdateTeam({ logoUrl: null }).value).toEqual({ logoUrl: null });
      expect(validateUpdateTeam({ name: 'N', sport: 'otro' }).value).toEqual({
        name: 'N',
        sport: 'otro',
      });
    });

    it('rechaza body vacío o sin campos válidos', () => {
      for (const body of [{}, [], { foo: 1 }, 'texto', null]) {
        const result = validateUpdateTeam(body);
        expect(result.value).toBeNull();
        expect(result.errors).toEqual([{ field: 'body', message: EMPTY_UPDATE_ERROR }]);
      }
    });

    it('rechaza campos inválidos presentes', () => {
      expect(validateUpdateTeam({ name: '' }).value).toBeNull();
      expect(validateUpdateTeam({ sport: 'rugby' }).value).toBeNull();
      expect(validateUpdateTeam({ logoUrl: 'nope' }).value).toBeNull();
    });
  });

  describe('validateAddMember', () => {
    it('normaliza el email (trim + lowercase) y valida forma', () => {
      expect(validateAddMember({ email: '  CAPITAN@Fenix.APP ' }).value).toEqual({
        email: 'capitan@fenix.app',
      });
      expect(validateAddMember({ email: 'sin-arroba' }).value).toBeNull();
      expect(validateAddMember({ email: '' }).value).toBeNull();
      expect(validateAddMember({ email: 42 }).value).toBeNull();
    });
  });

  describe('validateChangeRole', () => {
    it('enum role: acepta EXACTAMENTE capitan|jugador', () => {
      expect(ROLES).toEqual(['capitan', 'jugador']);
      for (const role of ROLES) {
        expect(validateChangeRole({ role }).value).toEqual({ role });
      }
      for (const role of ['entrenador', 'CAPITAN', '', 42, null]) {
        expect(validateChangeRole({ role }).value).toBeNull();
      }
    });
  });
});
