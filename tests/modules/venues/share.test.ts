import request from 'supertest';
import { createApp } from '../../../src/app';
import { createTestApp } from '../../helpers/venuesTestUtils';
import { __resetMockPrisma, __seedVenue } from '../../helpers/prismaMock';

describe('GET /share/venues/:venueId', () => {
  const app = createTestApp();

  beforeEach(() => {
    __resetMockPrisma();
  });

  it('publica metadatos de cancha y redirige al detalle sin exponer datos del dueño', async () => {
    __seedVenue({
      id: 'venue-a',
      name: 'Los Robles & "Central"',
      sports: ['futbol', 'basquetbol'],
      address: 'Av. Siempre Viva 742',
      city: 'Córdoba',
      photos: ['https://cdn.example.com/cancha.jpg?size=large&fit=cover'],
      ownerId: 'owner-private-id',
    });

    const response = await request(app).get('/share/venues/venue-a');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/text\/html/);
    expect(response.headers['cache-control']).toBe('public, max-age=300');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.text).toContain('property="og:title" content="Los Robles &amp; &quot;Central&quot; · Fénix"');
    expect(response.text).toContain('⚽ Fútbol · 🏀 Básquetbol · Av. Siempre Viva 742, Córdoba');
    expect(response.text).toContain(
      'https://cdn.example.com/cancha.jpg?size=large&amp;fit=cover',
    );
    expect(response.text).toContain('window.location.replace("http://localhost:5173/venues/venue-a")');
    expect(response.text).not.toContain('owner-private-id');
  });

  it('usa la ilustración local si la cancha no tiene foto', async () => {
    __seedVenue({ id: 'venue-a', name: 'Cancha del Parque', ownerId: 'owner-a' });

    const response = await request(app).get('/share/venues/venue-a');

    expect(response.status).toBe(200);
    expect(response.text).toContain(
      'property="og:image" content="http://localhost:5173/venue-share-fallback.svg"',
    );
    expect(response.text).toContain('name="twitter:card" content="summary_large_image"');
  });

  it('usa APP_BASE_URL para enlazar al frontend aunque CORS permita otros orígenes', async () => {
    __seedVenue({ id: 'venue-a', name: 'Cancha del Parque', ownerId: 'owner-a' });
    const appWithPublicBaseUrl = createApp({
      appBaseUrl: 'https://fenix.example',
      corsOrigins: ['https://staging.example'],
    });

    const response = await request(appWithPublicBaseUrl).get('/share/venues/venue-a');

    expect(response.status).toBe(200);
    expect(response.text).toContain(
      'property="og:image" content="https://fenix.example/venue-share-fallback.svg"',
    );
    expect(response.text).toContain('window.location.replace("https://fenix.example/venues/venue-a")');
  });

  it.each([
    ['missing', false],
    ['archived', true],
  ])('no expone una cancha %s', async (id, archived) => {
    if (archived) {
      __seedVenue({ id: 'archived', name: 'Cancha privada', ownerId: 'owner-a', archived: true });
    }

    const response = await request(app).get(`/share/venues/${id}`);

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ status: 'error', message: 'Cancha no encontrada' });
  });

  it('escapa contenido activo en el nombre antes de incluirlo en los metadatos', async () => {
    __seedVenue({
      id: 'venue-a',
      name: '</script><img src=x onerror=alert(1)>',
      ownerId: 'owner-a',
    });

    const response = await request(app).get('/share/venues/venue-a');

    expect(response.status).toBe(200);
    expect(response.text).toContain('&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;');
    expect(response.text).not.toContain('</script><img src=x');
  });
});
