/**
 * Serialización de comunas (SCRUM-45). Formato wire en TODAS las respuestas:
 *   ComunaView: { id, nombre }
 * `region` no se expone (hoy el catálogo es solo la RM).
 */
export interface ComunaView {
  id: string;
  nombre: string;
}

export interface ComunaRow {
  id: string;
  nombre: string;
}

export function toComunaView(row: ComunaRow): ComunaView {
  return { id: row.id, nombre: row.nombre };
}

/**
 * Ordena por `nombre` con collation en español (la Ñ va después de la N;
 * las tildes no alteran el orden base). Desempata por id para ser estable.
 */
export function sortComunas(comunas: ComunaView[]): ComunaView[] {
  return [...comunas].sort((a, b) => a.nombre.localeCompare(b.nombre, 'es') || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Filas de join (user_comunas / team_comunas) con la comuna incluida → ComunaView[] ordenadas. */
export function comunasFromLinks(links: { comuna?: ComunaRow | null }[]): ComunaView[] {
  const views: ComunaView[] = [];
  for (const link of links) {
    if (link.comuna) {
      views.push(toComunaView(link.comuna));
    }
  }
  return sortComunas(views);
}
