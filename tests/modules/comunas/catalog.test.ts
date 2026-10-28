import request from 'supertest';
import { sortComunas } from '../../../src/modules/comunas/serialization';
import { COMUNA_ID_PATTERN } from '../../../src/modules/comunas/validation';
import { createTestApp } from '../../helpers/authTestUtils';
import { comunasCatalog, comunasMigrationSql } from '../../helpers/comunasCatalog';
import { __resetMockPrisma } from '../../helpers/prismaMock';

/** Las 52 comunas de la RM del ticket (SPEC-A), agrupadas por provincia. */
const EXPECTED_NOMBRES = [
  // Provincia de Santiago (32)
  'Cerrillos', 'Cerro Navia', 'Conchalí', 'El Bosque', 'Estación Central', 'Huechuraba',
  'Independencia', 'La Cisterna', 'La Florida', 'La Granja', 'La Pintana', 'La Reina',
  'Las Condes', 'Lo Barnechea', 'Lo Espejo', 'Lo Prado', 'Macul', 'Maipú', 'Ñuñoa',
  'Pedro Aguirre Cerda', 'Peñalolén', 'Providencia', 'Pudahuel', 'Quilicura', 'Quinta Normal',
  'Recoleta', 'Renca', 'San Joaquín', 'San Miguel', 'San Ramón', 'Santiago', 'Vitacura',
  // Cordillera
  'Puente Alto', 'Pirque', 'San José de Maipo',
  // Chacabuco
  'Colina', 'Lampa', 'Tiltil',
  // Maipo
  'San Bernardo', 'Buin', 'Calera de Tango', 'Paine',
  // Melipilla
  'Melipilla', 'Alhué', 'Curacaví', 'María Pinto', 'San Pedro',
  // Talagante
  'Talagante', 'El Monte', 'Isla de Maipo', 'Padre Hurtado', 'Peñaflor',
];

describe('Migración add_comunas: seed del catálogo (SCRUM-45, AC-A1 estático)', () => {
  it('el INSERT carga exactamente las 52 comunas del ticket, con slugs ascii únicos', () => {
    const catalog = comunasCatalog();
    expect(catalog).toHaveLength(52);
    expect(catalog.map((c) => c.nombre).sort()).toEqual([...EXPECTED_NOMBRES].sort());
    expect(new Set(catalog.map((c) => c.id)).size).toBe(52);
    for (const { id } of catalog) {
      expect(id).toMatch(COMUNA_ID_PATTERN);
    }
    expect(catalog).toEqual(
      expect.arrayContaining([
        { id: 'nunoa', nombre: 'Ñuñoa' },
        { id: 'santiago', nombre: 'Santiago' },
        { id: 'san-miguel', nombre: 'San Miguel' },
        { id: 'san-jose-de-maipo', nombre: 'San José de Maipo' },
        { id: 'pedro-aguirre-cerda', nombre: 'Pedro Aguirre Cerda' },
      ]),
    );
  });

  it('el INSERT es idempotente y el DOWN está documentado en el encabezado', () => {
    const sql = comunasMigrationSql();
    expect(sql).toContain('ON CONFLICT ("id") DO NOTHING');
    expect(sql).toMatch(/--\s+DROP TABLE IF EXISTS "team_comunas";/);
    expect(sql).toMatch(/--\s+DROP TABLE IF EXISTS "user_comunas";/);
    expect(sql).toMatch(/--\s+DROP TABLE IF EXISTS "comunas";/);
  });
});

describe('sortComunas (collation es)', () => {
  it('la Ñ va después de la N y antes de la O; las tildes no alteran el orden base', () => {
    const sorted = sortComunas([
      { id: 'o', nombre: 'Osorno' },
      { id: 'nunoa', nombre: 'Ñuñoa' },
      { id: 'n', nombre: 'Nueva' },
      { id: 'maipu', nombre: 'Maipú' },
      { id: 'maipo', nombre: 'Maipo' },
    ]);
    expect(sorted.map((c) => c.nombre)).toEqual(['Maipo', 'Maipú', 'Nueva', 'Ñuñoa', 'Osorno']);
  });

  it('desempata por id y no muta el array recibido', () => {
    const input = [
      { id: 'b', nombre: 'X' },
      { id: 'a', nombre: 'X' },
      { id: 'a', nombre: 'X' },
    ];
    expect(sortComunas(input).map((c) => c.id)).toEqual(['a', 'a', 'b']);
    expect(input[0].id).toBe('b');
  });
});

describe('GET /api/comunas (SCRUM-45, AC-A2)', () => {
  beforeEach(() => {
    __resetMockPrisma();
  });

  it('sin token → 200 con las 52 comunas { id, nombre } ordenadas y Cache-Control público', async () => {
    const res = await request(createTestApp()).get('/api/comunas');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=3600');
    expect(res.body.status).toBe('success');
    const comunas = res.body.data.comunas as { id: string; nombre: string }[];
    expect(comunas).toHaveLength(52);
    for (const comuna of comunas) {
      expect(Object.keys(comuna).sort()).toEqual(['id', 'nombre']);
    }
    const nombres = comunas.map((c) => c.nombre);
    expect(nombres).toEqual([...nombres].sort((a, b) => a.localeCompare(b, 'es')));
    expect(nombres[0]).toBe('Alhué');
    expect(nombres[nombres.length - 1]).toBe('Vitacura');
    // Ñuñoa después de todas las que empiezan con N/M y antes de las que empiezan con P.
    const idx = nombres.indexOf('Ñuñoa');
    expect(nombres[idx - 1]).toBe('Melipilla');
    expect(nombres[idx + 1]).toBe('Padre Hurtado');
  });

  it('un token inválido no afecta (ruta pública)', async () => {
    const res = await request(createTestApp()).get('/api/comunas').set('Authorization', 'Bearer basura');
    expect(res.status).toBe(200);
  });
});
