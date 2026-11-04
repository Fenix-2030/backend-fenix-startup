/**
 * Reloj del proceso, inyectable para tests deterministas (SCRUM-95).
 *
 * Las reglas que dependen de la hora actual (p. ej. "no se responde un
 * desafío cuya fecha ya pasó") leen `clock.now()` en vez de `new Date()`, y
 * los tests fijan el instante con `jest.spyOn(clock, 'now')`, incluido el
 * límite exacto `startAt == now`.
 */
export const clock = {
  now: (): Date => new Date(),
};
