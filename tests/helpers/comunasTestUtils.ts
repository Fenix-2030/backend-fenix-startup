/**
 * Casos de `comunaIds` inválidos (SCRUM-45, AC-A4) compartidos por los tests
 * de register, PUT /users/me/comunas y teams. Cada caso trae el mensaje
 * EXACTO esperado en `errors[{ field: 'comunaIds' }]`.
 */
export const INVALID_COMUNA_IDS_CASES: { name: string; value: unknown; message: string }[] = [
  { name: '[] vacío', value: [], message: 'Elegí entre 1 y 5 comunas' },
  {
    name: '6 elementos',
    value: ['nunoa', 'macul', 'santiago', 'providencia', 'la-reina', 'penalolen'],
    message: 'Elegí entre 1 y 5 comunas',
  },
  { name: 'duplicados', value: ['nunoa', 'macul', 'nunoa'], message: 'Hay comunas repetidas' },
  { name: 'id inexistente', value: ['nunoa', 'atlantida'], message: 'Comuna inválida: atlantida' },
  { name: 'no-array (string)', value: 'nunoa', message: 'Elegí entre 1 y 5 comunas' },
  { name: 'no-array (null)', value: null, message: 'Elegí entre 1 y 5 comunas' },
  { name: 'elementos no-string', value: ['nunoa', 42], message: 'Comuna inválida' },
  { name: 'id con forma inválida (no se refleja)', value: ['<script>'], message: 'Comuna inválida' },
];
