import {
  SPORTS,
  ROLES,
  validateAddMember,
  validateChangeRole,
  validateCreateTeam,
  validateUpdateTeam,
  EMPTY_UPDATE_ERROR,
  FORMAT_ERROR,
  FORMAT_SPORT_ERROR,
  TEAM_FORMATS,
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
        format: null, // SCRUM-220: ausente → sin formato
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

    describe('format (SCRUM-220)', () => {
      it('tokens: EXACTAMENTE f5|f7|f11, y solo con fútbol', () => {
        expect(TEAM_FORMATS).toEqual(['f5', 'f7', 'f11']);
        for (const format of TEAM_FORMATS) {
          expect(validateCreateTeam({ name: 'A', sport: 'futbol', format }).value?.format).toBe(format);
        }
      });

      it('ausente o null → null, con cualquier deporte', () => {
        for (const sport of SPORTS) {
          expect(validateCreateTeam({ name: 'A', sport }).value?.format).toBeNull();
          expect(validateCreateTeam({ name: 'A', sport, format: null }).value?.format).toBeNull();
        }
      });

      it.each(['F7', 'f6', 'f 7', '', '7', 7, true, ['f7'], { f: 7 }])('token inválido %p → error en `format`', (format) => {
        const result = validateCreateTeam({ name: 'A', sport: 'futbol', format });
        expect(result.value).toBeNull();
        expect(result.errors).toEqual([{ field: 'format', message: FORMAT_ERROR }]);
      });

      it.each(['basquetbol', 'otro'])('formato válido con sport=%s → error en `format` (solo fútbol)', (sport) => {
        const result = validateCreateTeam({ name: 'A', sport, format: 'f7' });
        expect(result.value).toBeNull();
        expect(result.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
      });

      it('deporte inválido + formato válido: se informa el deporte, no un error cruzado', () => {
        const result = validateCreateTeam({ name: 'A', sport: 'tenis', format: 'f7' });
        expect(result.value).toBeNull();
        expect(result.errors.map((e) => e.field)).toEqual(['sport']);
      });

      it('deporte que no es fútbol + token inválido: un solo error de `format` (el del token)', () => {
        const result = validateCreateTeam({ name: 'A', sport: 'otro', format: 'f9' });
        expect(result.value).toBeNull();
        expect(result.errors).toEqual([{ field: 'format', message: FORMAT_ERROR }]);
      });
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

    describe('format (SCRUM-220)', () => {
      it('solo `format` ya es un patch válido: token o null (quitar)', () => {
        for (const format of TEAM_FORMATS) {
          expect(validateUpdateTeam({ format }).value).toEqual({ format });
        }
        expect(validateUpdateTeam({ format: null }).value).toEqual({ format: null });
      });

      it('sin la clave `format` el patch no la lleva (no se pisa el formato guardado)', () => {
        expect(validateUpdateTeam({ name: 'N' }).value).toEqual({ name: 'N' });
        expect(validateUpdateTeam({ sport: 'futbol' }).value).toEqual({ sport: 'futbol' });
      });

      it.each(['F7', 'f6', '', 7, false, ['f7'], {}])('token inválido %p → error en `format`', (format) => {
        const result = validateUpdateTeam({ format });
        expect(result.value).toBeNull();
        expect(result.errors).toEqual([{ field: 'format', message: FORMAT_ERROR }]);
      });

      it('deporte y formato en el mismo body: fútbol sí; otro deporte con formato → error en `format`', () => {
        expect(validateUpdateTeam({ sport: 'futbol', format: 'f11' }).value).toEqual({ sport: 'futbol', format: 'f11' });
        for (const sport of ['basquetbol', 'otro']) {
          const result = validateUpdateTeam({ sport, format: 'f5' });
          expect(result.value).toBeNull();
          expect(result.errors).toEqual([{ field: 'format', message: FORMAT_SPORT_ERROR }]);
        }
      });

      it('otro deporte con `format: null` es válido (ya queda sin formato)', () => {
        expect(validateUpdateTeam({ sport: 'otro', format: null }).value).toEqual({ sport: 'otro', format: null });
      });

      it('deporte inválido + formato válido: se informa el deporte', () => {
        const result = validateUpdateTeam({ sport: 'rugby', format: 'f7' });
        expect(result.value).toBeNull();
        expect(result.errors.map((e) => e.field)).toEqual(['sport']);
      });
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
