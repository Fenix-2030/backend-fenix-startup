import { Router, type Request, type Response } from 'express';
import { asyncHandler } from '../../utils/asyncHandler';
import { VenuesService, type VenueSharePreview } from './service';

const SPORT_COPY: Record<string, string> = {
  futbol: '⚽ Fútbol',
  basquetbol: '🏀 Básquetbol',
  otro: '🏟️ Otro deporte',
};

function escapeHtml(value: string): string {
  const entities: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  };
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

function safeFrontendOrigin(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username !== '' || url.password !== '') {
    throw new Error('El origen de la app para compartir debe ser una URL http(s) válida');
  }
  return url.origin;
}

function imageUrl(venue: VenueSharePreview, frontendOrigin: string): string {
  const photo = venue.photos[0];
  if (photo) {
    try {
      const url = new URL(photo);
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.href;
    } catch {
      // Fotos históricas inválidas usan la ilustración local.
    }
  }
  return `${frontendOrigin}/venue-share-fallback.svg`;
}

function description(venue: VenueSharePreview): string {
  const sports = venue.sports.map((sport) => SPORT_COPY[sport] ?? SPORT_COPY.otro).join(' · ');
  const summary = [sports, `${venue.address}, ${venue.city}`].filter(Boolean).join(' · ');
  return summary.length <= 200 ? summary : `${summary.slice(0, 197).trimEnd()}…`;
}

function scriptString(value: string): string {
  const escapes: Record<string, string> = {
    '<': '\\u003c',
    '>': '\\u003e',
    '&': '\\u0026',
    '\u2028': '\\u2028',
    '\u2029': '\\u2029',
  };
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (character) => escapes[character]);
}

function renderSharePage(venue: VenueSharePreview, frontendOrigin: string): string {
  const title = `${venue.name} · Fénix`;
  const summary = description(venue);
  const image = imageUrl(venue, frontendOrigin);
  const destination = `${frontendOrigin}/venues/${encodeURIComponent(venue.id)}`;

  return `<!doctype html>
<html lang="es">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <meta property="og:type" content="website">
    <meta property="og:locale" content="es_CL">
    <meta property="og:site_name" content="Fénix">
    <meta property="og:title" content="${escapeHtml(title)}">
    <meta property="og:description" content="${escapeHtml(summary)}">
    <meta property="og:image" content="${escapeHtml(image)}">
    <meta property="og:image:alt" content="Cancha de ${escapeHtml(venue.name)}">
    <meta name="twitter:card" content="summary_large_image">
    <meta name="twitter:title" content="${escapeHtml(title)}">
    <meta name="twitter:description" content="${escapeHtml(summary)}">
    <meta name="twitter:image" content="${escapeHtml(image)}">
    <title>${escapeHtml(title)}</title>
    <script>window.location.replace(${scriptString(destination)});</script>
  </head>
  <body>
    <p>Abriendo la cancha en Fénix… <a href="${escapeHtml(destination)}">Continuar</a></p>
  </body>
</html>`;
}

export function venueShareRouter(options: { frontendOrigin: string }): Router {
  const router = Router();
  const service = new VenuesService();
  const frontendOrigin = safeFrontendOrigin(options.frontendOrigin);

  router.get('/:venueId', asyncHandler(async (req: Request, res: Response) => {
    const venue = await service.getSharePreview(req.params.venueId);
    res
      .status(200)
      .type('html')
      .set('Cache-Control', 'public, max-age=300')
      .set('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
      .set('Referrer-Policy', 'no-referrer')
      .set('X-Content-Type-Options', 'nosniff')
      .send(renderSharePage(venue, frontendOrigin));
  }));

  return router;
}
