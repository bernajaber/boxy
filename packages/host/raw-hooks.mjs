import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

/**
 * Node module hooks for Vite's `?raw` imports (a file's text as the default export), so the host's sources run the
 * same under tsx (tests, apps/server) as in the desktop's Vite build. Registered by raw-loader.mjs.
 *
 * `rawHooks` are synchronous, for `module.registerHooks`, which also covers `require()`: a CommonJS package (the
 * desktop app's tests) loads the host that way under tsx. On that path tsx drops the `?raw` query before resolving and
 * runs no load hooks, so the files the host imports with `?raw` are known by path (`RAW_FILES`) and resolve to a
 * CommonJS module holding their text. `resolve` and `load` do the `import` half for `module.register`, on Nodes without
 * `registerHooks`.
 */

const RAW = '?raw';

/** The files the host imports with `?raw`; never run as code. */
const RAW_FILES = ['src/canvas/kit.js', 'src/canvas/kit.css'].map(
  f => new URL(f, import.meta.url).href,
);

const text = url => readFileSync(new URL(url), 'utf8');

const rawModule = url => ({
  format: 'module',
  source: `export default ${JSON.stringify(text(url.slice(0, -RAW.length)))};`,
  shortCircuit: true,
});

/** A CommonJS module exporting the file's text, for `require()`. */
function requireShim(url) {
  const dir = join(tmpdir(), 'n8n-werk-raw');
  const file = join(
    dir,
    `${createHash('sha1').update(url).digest('hex').slice(0, 16)}.cjs`,
  );

  mkdirSync(dir, {recursive: true});
  // Whole or not at all: test files running side by side write and load the same one.
  writeFileSync(
    `${file}.${process.pid}`,
    `module.exports = ${JSON.stringify(text(url))};\n`,
  );

  renameSync(`${file}.${process.pid}`, file);

  return pathToFileURL(file).href;
}

export const rawHooks = {
  resolve(specifier, context, next) {
    const raw = specifier.endsWith(RAW);
    const resolved = next(
      raw ? specifier.slice(0, -RAW.length) : specifier,
      context,
    );

    if (!raw && !RAW_FILES.includes(resolved.url)) return resolved;

    if (context.conditions?.includes('require'))
      return {
        url: requireShim(resolved.url),
        format: 'commonjs',
        shortCircuit: true,
      };

    return {url: `${resolved.url}${RAW}`, shortCircuit: true};
  },
  load(url, context, next) {
    return url.endsWith(RAW) ? rawModule(url) : next(url, context);
  },
};

export async function resolve(specifier, context, next) {
  if (!specifier.endsWith(RAW)) return next(specifier, context);
  const resolved = await next(specifier.slice(0, -RAW.length), context);

  return {url: `${resolved.url}${RAW}`, shortCircuit: true};
}

export async function load(url, context, next) {
  return url.endsWith(RAW) ? rawModule(url) : next(url, context);
}
