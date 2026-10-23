import { COMUNAS_COUNT_ERROR } from '../../src/modules/comunas/validation';
/**
 * Casos de `comunaIds` inválidos (SCRUM-45, AC-A4) compartidos por los tests
 * de register, PUT /users/me/comunas y teams. Cada caso trae el mensaje
 * EXACTO esperado en `errors[{ field: 'comunaIds' }]`.
 */
export const INVALID_COMUNA_IDS_CASES: { name: string; value: unknown; message: string }[] = [
  { name: '[] vacío', value: [], message: COMUNAS_COUNT_ERROR },
  {
    name: '6 elementos',
    value: ['nunoa', 'macul', 'santiago', 'providencia', 'la-reina', 'penalolen'],
    message: COMUNAS_COUNT_ERROR,
  },
  { name: 'duplicados', value: ['nunoa', 'macul', 'nunoa'], message: 'Hay comunas repetidas' },
  { name: 'id inexistente', value: ['nunoa', 'atlantida'], message: 'Comuna inválida: atlantida' },
  { name: 'no-array (string)', value: 'nunoa', message: COMUNAS_COUNT_ERROR },
  { name: 'no-array (null)', value: null, message: COMUNAS_COUNT_ERROR },
  { name: 'elementos no-string', value: ['nunoa', 42], message: 'Comuna inválida' },
  { name: 'id con forma inválida (no se refleja)', value: ['<script>'], message: 'Comuna inválida' },
];
