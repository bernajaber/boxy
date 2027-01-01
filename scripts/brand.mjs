// Puts Boxy's name where upstream (n8n-io/werk) says its own. Safe to run again: do it after each merge from upstream.
// Comments keep upstream's wording, so merges conflict less; `@n8n-werk/*`, `werk://` and `WERK_*` are internal and stay.
// Usage: node scripts/brand.mjs [--check]
import {spawnSync} from 'node:child_process';
import {readFileSync, writeFileSync} from 'node:fs';

const check = process.argv.includes('--check');

/** Upstream's own past names and folders, or texts about n8n's own service. */
const SKIP = [
  /^scripts\/brand\.mjs$/,
  /^apps\/server\//,
  /^packages\/protocol\/src\/constants\/mcp-oauth\.ts$/,
  /^packages\/host\/src\/stores\/workspace\/migrations\.ts$/,
  /^packages\/host\/evals\//,
  /(^|\/)CHANGELOG\.md$/,
  // These name n8n Werk on purpose: Boxy must leave its data alone.
  /^apps\/cli\/test\/connect\.test\.ts$/,
  /^apps\/desktop\/test\/factory-reset\.test\.ts$/,
];

const COMMENT = /^\s*(\/\/|\/\*|\*|\{\/\*|#(?!!| ))/;

const grep = spawnSync(
  'git',
  [
    'grep',
    '-lIE',
    'n8n Werk|\\.n8n-werk|[Aa]n Boxy',
    '--',
    'apps',
    'packages',
    '.agents',
  ],
  {encoding: 'utf8'},
);

if (grep.error) throw grep.error;

if (grep.status !== 0 && grep.status !== 1) {
  throw new Error(
    grep.stderr?.trim() || `git grep failed with exit code ${grep.status}`,
  );
}

const files = (grep.stdout ?? '')
  .split('\n')
  .filter(f => f && !SKIP.some(s => s.test(f)));

let changed = 0;

for (const file of files) {
  const before = readFileSync(file, 'utf8');
  const code = /\.(ts|tsx|mjs|cjs|js|mts|css|sh|yml)$/.test(file);

  const after = before
    .split('\n')
    .map(line =>
      code && COMMENT.test(line)
        ? line
        : line
            .replace(/\b([Aa])n (?:n8n Werk|Boxy)\b/g, '$1 Boxy')
            .replaceAll('n8n Werk', 'Boxy')
            .replace(
              /(?<![\w@])((?:\\\\)?\.)n8n-werk(?=[\w/'"`\\-]|$)/gm,
              '$1boxy',
            ),
    )
    .join('\n');

  if (after === before) continue;
  changed++;
  if (check) console.log(file);
  else writeFileSync(file, after);
}

console.log(
  `${changed} files ${check ? 'still say' : 'no longer say'} n8n Werk`,
);

if (check && changed) process.exitCode = 1;
