/** Longest name `shortCommand` gives. */
const MAX_NAME = 40;

/** Programs that run a script: for these, the script is what names the command. */
const RUNNERS = new Set([
  'sh',
  'bash',
  'zsh',
  'fish',
  'node',
  'bun',
  'deno',
  'tsx',
  'ts-node',
  'python',
  'python3',
  'ruby',
  'perl',
]);

/**
 * A command's name as people would say it: `pnpm release:mac`, `fake-build.sh`. Used for background commands, so the
 * user reads what's running rather than a job id, and the agent's summaries name it the same way.
 */
export function shortCommand(command: string): string {
  // The last part of a chain is the one that runs long: `cd apps/desktop && pnpm dev` is `pnpm dev`.
  const last =
    command
      .split(/&&|;|\|\|/)
      .at(-1)
      ?.trim() || command.trim();

  const words = [
    ...last.matchAll(
      /"([^"]*)"|'([^']*)'|((?:[A-Za-z]:\\|\\\\)[^"'\r\n]*?\.exe)(?=\s|$)|(\S+)/gi,
    ),
  ].map(m => m[1] ?? m[2] ?? m[3] ?? m[4] ?? '');

  // Leading `NAME=value` settings and wrappers like `exec` or `env` don't name it.
  while (
    words.length > 1 &&
    (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!) ||
      ['env', 'exec', 'time', 'nohup', 'caffeinate'].includes(words[0]!))
  )
    words.shift();

  const [program = '', ...rest] = words;
  const base = basename(program);
  const args = positional(rest);
  let name: string;

  if (RUNNERS.has(base.replace(/\.exe$/i, ''))) {
    const script = args[0];
    name = script && /[.\\/]/.test(script) ? basename(script) : base;
  } else {
    name = args[0] ? `${base} ${args[0]}` : base;
  }

  return name.length > MAX_NAME ? `${name.slice(0, MAX_NAME - 1)}…` : name;
}

/** Options that take the next word as their value, e.g. `pnpm --filter desktop dev`. */
const VALUE_OPTIONS = new Set([
  '--filter',
  '-F',
  '-C',
  '--dir',
  '--prefix',
  '--cwd',
  '--workspace',
  '-w',
  '-m',
]);

/** The arguments that aren't options or option values. */
function positional(args: string[]): string[] {
  const out: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;

    // `-m module` names the module run, so its value is what counts.
    if (a === '-m' && args[i + 1]) {
      out.push(args[++i]!);
      continue;
    }

    if (VALUE_OPTIONS.has(a)) i++;
    else if (!a.startsWith('-')) out.push(a);
  }

  return out;
}

function basename(p: string): string {
  return (
    p
      .replace(/[\\/]+$/, '')
      .split(/[\\/]/)
      .at(-1) ?? p
  );
}
