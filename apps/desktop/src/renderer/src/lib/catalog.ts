import {host} from './host';

/**
 * Runs `load` now, and again when a newer models.dev catalog arrives or the computer comes back online (reading a list
 * is what makes the host look for one). Returns what stops it.
 */
export function followCatalog(load: () => void): () => void {
  load();
  const off = host.onCatalogChanged(load);
  window.addEventListener('online', load);

  return () => {
    off();
    window.removeEventListener('online', load);
  };
}
