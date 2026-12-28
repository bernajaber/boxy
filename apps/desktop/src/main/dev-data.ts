import {execFileSync} from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {join} from 'node:path';

import type {DevDataState} from '@n8n-werk/protocol/host-api/types';
import {app} from 'electron';

/** Another copy of the app holds the data folder a switch asked for. */
export class DataInUseError extends Error {
  constructor() {
    super('Another copy of the app has that data open.');
  }
}

/**
 * Whether a packaged copy of the app is running. Matched on its helper processes, named after the product; the dev
 * build's are "Electron Helper". (macOS's pgrep doesn't list the app's own main process.)
 */
export function stableAppRunning(
  product: string | readonly string[] = 'Boxy',
): boolean {
  if (process.platform === 'win32') return false;
  const products = typeof product === 'string' ? [product] : product;

  for (const name of products) {
    try {
      execFileSync('pgrep', ['-f', `${name} Helper`], {stdio: 'ignore'});

      return true;
    } catch {
      // pgrep exits 1 when nothing matches.
    }
  }

  return false;
}

/**
 * Entries inside a userData folder that make up the app's own state, excluding Electron caches, locks, and gigabytes
 * of checked-out worktrees. Used when cloning the stable app's data into a dev profile.
 */
const CLONE_ENTRIES = [
  'auth.json',
  'bots',
  'bots.json',
  'thread-routines.json',
  'canvas-themes.json',
  'database',
  'host-id',
  'memory',
  'models-catalog.json',
  'questioners.json',
  'settings.json',
  'skills',
  'threads',
  'usage',
  'usage-cache.json',
  'workspace.json',
] as const;

/**
 * Copies `src` into `dest`, using APFS copy-on-write clones on macOS (`cp -cR`) so gigabytes of threads and Postgres
 * data clone in a fraction of a second without duplicating disk blocks; falls back to `cpSync` elsewhere.
 */
function cloneEntry(src: string, dest: string): void {
  if (process.platform === 'darwin') {
    try {
      execFileSync('cp', ['-cR', src, dest], {stdio: 'ignore'});

      return;
    } catch {
      // Non-APFS volume or cross-device copy: fall back to a regular copy.
    }
  }

  cpSync(src, dest, {recursive: true, preserveTimestamps: true});
}

/** Copies the stable app's data into `dest` without its locks or stale database backup. */
export function cloneStableData(stableDir: string, dest: string): void {
  mkdirSync(dest, {recursive: true});

  for (const name of CLONE_ENTRIES) {
    const src = join(stableDir, name);
    if (!existsSync(src)) continue;

    if (name === 'database') {
      const dbDest = join(dest, 'database');
      mkdirSync(dbDest, {recursive: true});
      const inUse = join(src, 'in-use');
      if (existsSync(inUse)) cloneEntry(inUse, join(dbDest, 'in-use'));
      const pg = join(src, 'pg');

      if (existsSync(pg)) {
        cloneEntry(pg, join(dbDest, 'pg'));
        // Postgres leaves postmaster.pid while the stable app runs; clear it so the clone starts cleanly.
        rmSync(join(dbDest, 'pg', 'postmaster.pid'), {force: true});
      }

      continue;
    }

    cloneEntry(src, join(dest, name));
  }
}

/**
 * Resolves dev data folders for startup. An explicit `--user-data-dir` is pinned as given and never reads the user's
 * real `Application Support` dev profiles.
 */
export function resolveDevDataDirs({
  appDataDir,
  userDataDir,
  explicitUserData,
}: {
  appDataDir: string;
  userDataDir: string;
  explicitUserData: boolean;
}): {own: string; stable: string; root: string; pinned: boolean} {
  if (explicitUserData) {
    return {
      own: userDataDir,
      stable: userDataDir,
      root: `${userDataDir} Dev Profiles`,
      pinned: true,
    };
  }

  const werkDevDir = `${userDataDir} Dev`;
  const legacyDevDir = join(appDataDir, 'n8n Loop Dev');
  const useLegacyDevDir = !existsSync(werkDevDir) && existsSync(legacyDevDir);
  const werkDevProfilesDir = `${userDataDir} Dev Profiles`;
  const legacyDevProfilesDir = join(appDataDir, 'n8n Loop Dev Profiles');
  const devProfilesDir =
    useLegacyDevDir ||
    (!existsSync(werkDevProfilesDir) && existsSync(legacyDevProfilesDir))
      ? legacyDevProfilesDir
      : werkDevProfilesDir;

  return {
    own: useLegacyDevDir ? legacyDevDir : werkDevDir,
    stable: userDataDir,
    root: devProfilesDir,
    pinned: false,
  };
}

/**
 * Dev-only data folders. The dev build has a data folder of its own, so it never touches the stable app's threads,
 * worktrees or settings by itself; it can also start from factory settings, clone the stable app's data into a profile
 * while stable stays open, and go back to a saved state. Each folder under the profiles folder is a complete userData
 * folder; `active.json` names the one in use, or null for dev's own.
 *
 * The stable app's folder is used directly only after a manual takeover from the DEV menu, which lasts until dev quits
 * or switches away, and works only while the stable app is closed (one copy of the app per data folder). It's never
 * remembered, so a launch always starts on dev's own data.
 */
export class DevData {
  /** Whether this is the dev server instance; everything here is a no-op otherwise. */
  static readonly enabled = Boolean(process.env.ELECTRON_RENDERER_URL);

  /** The userData folder the app started with: the stable app's. */
  private readonly stable: string;
  private readonly root: string;
  private readonly pointer: string;
  /** Dev's own data folder. */
  private readonly own: string;
  /** When true (explicit --user-data-dir), dev profiles never override `own`. */
  private readonly pinned: boolean;
  /** Whether this session took over the stable app's folder. */
  private onStable = false;

  constructor(
    own: string,
    stable = app.getPath('userData'),
    root = `${stable} Dev Profiles`,
    options?: {pinned?: boolean},
  ) {
    this.own = own;
    this.stable = stable;
    this.root = root;
    this.pointer = join(this.root, 'active.json');
    this.pinned = options?.pinned ?? false;
  }

  /** Whether this session is pinned to an explicit --user-data-dir. */
  get isPinned(): boolean {
    return this.pinned;
  }

  /** The profile picked last time, if its folder still exists. */
  get active(): string | null {
    if (this.pinned) return null;

    try {
      const id = (
        JSON.parse(readFileSync(this.pointer, 'utf8')) as {id?: unknown}
      ).id;

      return typeof id === 'string' && existsSync(this.dir(id)) ? id : null;
    } catch {
      return null;
    }
  }

  /** The folder `apply` would point userData at. */
  target(): string {
    if (this.pinned) return this.own;
    if (this.onStable) return this.stable;
    const id = this.active;

    return id ? this.dir(id) : this.own;
  }

  /** Points userData at the folder in use. Call before the stores are made. */
  apply(): void {
    if (this.pinned) return;
    app.setPath('userData', this.target());
  }

  /**
   * Takes over the stable app's folder for this session (true), or gives it back (false). Refused while an installed
   * copy of the app runs: versions from before the data folder's lock write none, so the lock alone can't tell.
   */
  useStable(on: boolean): void {
    this.assertNotPinned();
    if (on && stableAppRunning()) throw new DataInUseError();
    this.onStable = on;
  }

  state(): DevDataState {
    const profiles = existsSync(this.root)
      ? readdirSync(this.root, {withFileTypes: true})
          .filter(e => e.isDirectory())
          .map(e => {
            const meta = this.meta(e.name);

            return {
              id: e.name,
              name: meta.name,
              createdAt: meta.createdAt,
              threads: this.countThreads(e.name),
            };
          })
          .sort((a, b) => b.createdAt - a.createdAt)
      : [];

    return {
      active: this.active,
      onStable: this.onStable,
      stablePath: this.stable,
      path: app.getPath('userData'),
      profiles,
    };
  }

  /** Makes an empty profile and selects it. */
  createFresh(): string {
    this.assertNotPinned();
    const createdAt = Date.now();
    const id = `fresh-${new Date(createdAt).toISOString().replace(/[:.]/g, '-')}`;
    mkdirSync(this.dir(id), {recursive: true});
    const name = `Fresh · ${new Date(createdAt).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})}`;
    writeFileSync(
      join(this.dir(id), 'dev-profile.json'),
      JSON.stringify({name, createdAt}),
    );

    this.select(id);

    return id;
  }

  /** Clones the stable app's data into a new profile and selects it. Safe while the stable app is running. */
  cloneFromStable(): string {
    this.assertNotPinned();
    const createdAt = Date.now();
    const id = `stable-${new Date(createdAt).toISOString().replace(/[:.]/g, '-')}`;
    const dest = this.dir(id);

    try {
      cloneStableData(this.stable, dest);
      const name = `Clone of stable · ${new Date(createdAt).toLocaleString(undefined, {dateStyle: 'medium', timeStyle: 'short'})}`;
      writeFileSync(
        join(dest, 'dev-profile.json'),
        JSON.stringify({name, createdAt}),
      );
    } catch (error) {
      rmSync(dest, {recursive: true, force: true});
      throw error;
    }

    this.select(id);

    return id;
  }

  /** Selects a profile, or dev's own folder with null, and gives the stable app's folder back. */
  select(id: string | null): void {
    this.assertNotPinned();
    this.onStable = false;
    if (id !== null && !existsSync(this.dir(id)))
      throw new Error('That database no longer exists.');
    mkdirSync(this.root, {recursive: true});
    writeFileSync(this.pointer, JSON.stringify({id}));
  }

  remove(id: string): void {
    this.assertNotPinned();
    if (id === this.active && !this.onStable)
      throw new Error('Switch to another database before deleting this one.');
    rmSync(this.dir(id), {recursive: true, force: true});
  }

  private assertNotPinned(): void {
    if (this.pinned)
      throw new Error('Cannot switch databases when --user-data-dir is set.');
  }

  private dir(id: string): string {
    if (!/^[\w.-]+$/.test(id)) throw new Error('Invalid database id.');

    return join(this.root, id);
  }

  private meta(id: string): {name: string; createdAt: number} {
    try {
      const m = JSON.parse(
        readFileSync(join(this.dir(id), 'dev-profile.json'), 'utf8'),
      ) as {
        name?: string;
        createdAt?: number;
      };

      return {name: m.name ?? id, createdAt: m.createdAt ?? 0};
    } catch {
      return {name: id, createdAt: 0};
    }
  }

  private countThreads(id: string): number {
    try {
      return readdirSync(join(this.dir(id), 'threads')).length;
    } catch {
      return 0;
    }
  }
}
