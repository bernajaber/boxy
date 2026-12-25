import {readFileSync} from 'node:fs';
import {join} from 'node:path';

import {HOST_FLAG_DEFAULTS} from '@n8n-werk/host/desktop';
import type {FeatureFlagId} from '@n8n-werk/protocol';

/**
 * A feature flag as saved in the data folder's settings, else `fallback`. Main reads `server` before any host
 * exists; scripts and tests pick outright with `forced`: '1' or '0'.
 */
export function savedFlag(
  dataDir: string,
  id: string,
  fallback: boolean,
  forced?: string,
): boolean {
  if (forced === '1' || forced === '0') return forced === '1';

  try {
    const saved = JSON.parse(
      readFileSync(join(dataDir, 'settings.json'), 'utf8'),
    ) as {featureFlags?: unknown} | null;

    const flags = saved?.featureFlags;
    // Builds that kept flags as a list of the ids turned on, as the settings store reads them.
    if (Array.isArray(flags)) return flags.includes(id) || fallback;
    const on = (flags as Record<string, unknown> | undefined)?.[id];

    return typeof on === 'boolean' ? on : fallback;
  } catch {
    return fallback;
  }
}

/**
 * All resolved desktop feature flags as saved in `settings.json`, falling back to the host's `HOST_FLAG_DEFAULTS`.
 */
export function savedFeatureFlags(
  dataDir: string,
): Record<FeatureFlagId, boolean> {
  const out = {...HOST_FLAG_DEFAULTS};

  try {
    const saved = JSON.parse(
      readFileSync(join(dataDir, 'settings.json'), 'utf8'),
    ) as {featureFlags?: unknown} | null;

    const flags = saved?.featureFlags;

    for (const id of Object.keys(HOST_FLAG_DEFAULTS) as FeatureFlagId[]) {
      const fallback = HOST_FLAG_DEFAULTS[id];

      if (Array.isArray(flags)) {
        out[id] = flags.includes(id) || fallback;
      } else {
        const on = (flags as Record<string, unknown> | undefined)?.[id];
        out[id] = typeof on === 'boolean' ? on : fallback;
      }
    }
  } catch {
    // Missing or unreadable settings.json: keep defaults.
  }

  return out;
}

/**
 * Whether the host runs in the local server process, keeping its data in the data folder's database, this launch:
 * on by default, overridable via `N8N_LOOP_SERVER` (or a legacy saved `server` flag).
 */
export function serverFlag(
  dataDir: string,
  forced = process.env.N8N_WERK_SERVER ?? process.env.N8N_LOOP_SERVER,
): boolean {
  return savedFlag(dataDir, 'server', true, forced);
}
