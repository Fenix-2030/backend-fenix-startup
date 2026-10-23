import {
  COMUNA_INVALID_ERROR,
  COMUNAS_COUNT_ERROR,
  comunaInvalidMessage,
  validateComunaIds,
  validateOptionalComunaIds,
} from '../../../src/modules/comunas/validation';
import { INVALID_COMUNA_IDS_CASES } from '../../helpers/comunasTestUtils';

describe('comunas/validation (SCRUM-45, wire-contract punto 2)', () => {
  it('acepta de 1 a 5 ids únicos con forma de slug y devuelve una copia', () => {
    const input = ['nunoa', 'san-miguel'];
    const result = validateComunaIds(input);
    expect(result).toEqual({ errors: [], value: ['nunoa', 'san-miguel'] });
    expect(result.value).not.toBe(input);
    expect(validateComunaIds(['a', 'b', 'c', 'd', 'e']).value).toHaveLength(5);
  });

  it.each(INVALID_COMUNA_IDS_CASES.filter((c) => c.name !== 'id inexistente'))(
    'rechaza $name con el mensaje del contrato',
    ({ value, message }) => {
      expect(validateComunaIds(value)).toEqual({ errors: [{ field: 'comunaIds', message }], value: null });
    },
  );

  it('un id inexistente con forma válida pasa la validación de forma (la existencia la chequea el servicio)', () => {
    expect(validateComunaIds(['atlantida']).value).toEqual(['atlantida']);
  });

  it('undefined/objeto/número → mensaje de cantidad', () => {
    for (const value of [undefined, {}, 3]) {
      expect(validateComunaIds(value).errors).toEqual([{ field: 'comunaIds', message: COMUNAS_COUNT_ERROR }]);
    }
  });

  it('mayúsculas, tildes o espacios no se reflejan', () => {
    for (const bad of ['Nunoa', 'ñuñoa', 'san miguel', '']) {
      expect(validateComunaIds([bad]).errors[0].message).toBe(COMUNA_INVALID_ERROR);
    }
  });

  describe('comunaInvalidMessage', () => {
    it('refleja el id si cumple ^[a-z0-9-]{1,64}$', () => {
      expect(comunaInvalidMessage('atlantida')).toBe('Comuna inválida: atlantida');
    });

    it('recorta a 64 caracteres antes de reflejar', () => {
      const long = 'a'.repeat(100);
      const result = validateComunaIds([long]);
      expect(result.errors[0].message).toBe(`Comuna inválida: ${'a'.repeat(64)}`);
      expect(comunaInvalidMessage(long)).toBe(`Comuna inválida: ${'a'.repeat(64)}`);
    });

    it('no refleja lo que no cumple el patrón ni lo que no es string', () => {
      expect(comunaInvalidMessage('x"><img src=x>')).toBe('Comuna inválida');
      expect(comunaInvalidMessage('')).toBe('Comuna inválida');
      expect(comunaInvalidMessage(7)).toBe('Comuna inválida');
    });
  });

  describe('validateOptionalComunaIds', () => {
    it('ausente (undefined) → sin error y present=false', () => {
      expect(validateOptionalComunaIds(undefined)).toEqual({ errors: [], present: false, value: null });
    });

    it('null cuenta como enviado y es inválido', () => {
      expect(validateOptionalComunaIds(null)).toEqual({
        errors: [{ field: 'comunaIds', message: COMUNAS_COUNT_ERROR }],
        present: true,
        value: null,
      });
    });

    it('válido → present=true con los ids', () => {
      expect(validateOptionalComunaIds(['macul'])).toEqual({ errors: [], present: true, value: ['macul'] });
    });
  });
});
