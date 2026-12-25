import type {ApprovalPolicy} from '@n8n-werk/protocol';

import {scanCommand, shellWords} from './shell-scan.ts';

export type Decision = 'allow' | 'ask' | 'deny';

// Read-only commands that are safe to run without asking under the "ask" policy, whatever their arguments (bar
// UNSAFE_OPTIONS).
const SAFE_COMMANDS = new Set(
  'ls pwd cat head tail wc stat which echo du df grep find jq cut nl tr printf readlink realpath basename dirname diff cmp od true'.split(
    ' ',
  ),
);

// Safe whatever arguments they get, so `xargs` may hand them text read from a pipe or a file name: SAFE_COMMANDS but
// find, whose -exec and -delete could come in that way.
const XARGS_COMMANDS = new Set([...SAFE_COMMANDS].filter(c => c !== 'find'));

// Read-only unless given one of the options that make them write a file or run a program. Long options are matched
// by any prefix too, since getopt and git take an unambiguous one: `sort --outp=x` is `sort --output=x`.
const CHECKED_COMMANDS: Record<string, (args: string[]) => boolean> = {
  rg: args => !args.some(a => longOption(a, 'pre', 'hostname-bin')),
  fd: args =>
    !args.some(
      a => /^-[^-]*[xX]/.test(a) || longOption(a, 'exec', 'exec-batch'),
    ),
  // -R writes 00Tree.html into every folder.
  tree: args =>
    !args.some(a => /^-[^-]*[oR]/.test(a) || longOption(a, 'output')),
  file: args => !args.some(a => /^-[^-]*C/.test(a) || longOption(a, 'compile')),
  sort: args =>
    !args.some(
      a => /^-[^-]*o/.test(a) || longOption(a, 'output', 'compress-program'),
    ),
  // `uniq in out` writes `out`.
  uniq: args =>
    operands(args, /^-[fsw]$|^--(skip-fields|skip-chars|check-chars)$/) <= 1,
  sed: isReadOnlySed,
  git: isReadOnlyGit,
  xargs: isReadOnlyXargs,
  curl: isReadOnlyCurl,
};

const GIT_READ_COMMANDS = new Set(
  'status diff log show rev-parse ls-files blame ls-tree cat-file rev-list describe shortlog merge-base check-ignore show-ref for-each-ref name-rev cherry count-objects'.split(
    ' ',
  ),
);

// Options of `git branch` that delete, rename, copy, force or set upstreams.
const GIT_BRANCH_WRITES = {
  short: /^-[^-]*[dDmMcCfut]/,
  long: 'delete move copy force track no-track set-upstream-to set-upstream unset-upstream edit-description create-reflog recurse-submodules'.split(
    ' ',
  ),
};

// Options of `git tag` that create, delete, sign or verify (which runs gpg).
const GIT_TAG_WRITES = {
  short: /^-[^-]*[dasufmFev]/,
  long: 'delete annotate sign no-sign local-user force message file edit no-edit verify create-reflog cleanup trailer'.split(
    ' ',
  ),
};

// git commands that list by default, and create, delete or change with these options.
const GIT_LIST_WRITES = new Map([
  ['branch', GIT_BRANCH_WRITES],
  ['tag', GIT_TAG_WRITES],
]);

const GIT_LISTS =
  /^-[^-]*l|^--(list|contains|no-contains|merged|no-merged|points-at)(=|$)/;

const GIT_LIST_VALUED =
  /^--(contains|no-contains|merged|no-merged|points-at|sort|format)$|^-n$/;

// GNU sed's long options that neither write nor take a value.
const SED_FLAGS = new Set(
  '--regexp-extended --posix --separate --null-data --zero-terminated --unbuffered --sandbox --debug'.split(
    ' ',
  ),
);

// A regex whose [...] sets are all closed, holding no other bracket than a leading ] and those of a class like [:alpha:].
const SED_REGEX =
  /^(?:[^[\\]|\\[^]|\[(?:\^?\]|(?!\^?\]))(?:\[:[a-z]+:\]|\\[^[\]]|[^[\]\\])*\])*$/;

// Read-only curl options (HTTP GET/HEAD to stdout; no file writes, request bodies, config files or credentials).
const CURL_FLAGS = new Set(
  '--silent --show-error --location --include --head --fail --fail-with-body --verbose --insecure --globoff --ipv4 --ipv6 --no-buffer --compressed --http1.1 --http2 --no-progress-meter --get'.split(
    ' ',
  ),
);

const CURL_VALUED_LONG = new Set(
  '--header --user-agent --referer --max-time --connect-timeout --max-redirs --max-filesize --retry --retry-delay --retry-max-time --write-out --range --request --url'.split(
    ' ',
  ),
);

const CURL_READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Always asked about under the "auto" policy; only "yolo" runs them without asking.
const DANGEROUS_COMMANDS = [
  /\brm\s+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)\b/i,
  /\bsudo\b/,
  /\bgit\s+push\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\b.*-[a-z]*f/,
  /\b(curl|wget)\b.*\|\s*(ba|z)?sh\b/,
  /\bchmod\s+-R\b/,
  /\bmkfs\b|\bdd\s+if=/,
];

// Options that make an otherwise read-only command write or run something, e.g. `find -exec`, `git diff --output`.
const UNSAFE_OPTIONS = /^-(exec|execdir|ok|okdir|delete|fls|fprint\w*)$/;

// Shell loops, which the read-only policy can't check, since what they run depends on what they loop over.
const LOOP = /^(for|while|until|select)(\s|$)/;

export function decideExec(policy: ApprovalPolicy, command: string): Decision {
  const cmd = command.trim();
  if (policy === 'yolo') return 'allow';
  if (policy === 'read-only') return isSafe(cmd) ? 'allow' : 'deny';
  if (isDangerous(cmd)) return 'ask';
  if (policy === 'auto') return 'allow';

  return isSafe(cmd) ? 'allow' : 'ask';
}

export function decideWrite(policy: ApprovalPolicy): Decision {
  if (policy === 'read-only') return 'deny';

  return policy === 'auto' || policy === 'yolo' ? 'allow' : 'ask';
}

/**
 * Reaching a folder outside the workspace is asked about under every policy but "yolo"; "read-only" asks too, since
 * reading there is fine and writes are still refused by the write check that follows. A read-only subagent asks only
 * when its parent would, so it never asks under a "yolo" parent.
 */
export function decideExternal(
  policy: ApprovalPolicy,
  parent?: ApprovalPolicy,
): Decision {
  if (policy === 'read-only' && parent) return decideExternal(parent);

  return policy === 'yolo' ? 'allow' : 'ask';
}

/**
 * Running a command outside the sandbox, with the user's full permissions, is asked about under every policy but
 * "yolo", whatever the command; "read-only" refuses it.
 */
export function decideOutsideSandbox(policy: ApprovalPolicy): Decision {
  if (policy === 'yolo') return 'allow';

  return policy === 'read-only' ? 'deny' : 'ask';
}

/**
 * MCP tools can't be inspected, so only the server's own read-only hint lets them skip a question. That hint is the
 * server's claim, not something Boxy checked, so under the "read-only" policy it isn't enough on its own: those calls
 * are asked about, and the rest refused. A read-only subagent asks only when its parent would, which for read-only
 * tools is only under a read-only parent.
 */
export function decideMcp(
  policy: ApprovalPolicy,
  readOnly: boolean,
  parent?: ApprovalPolicy,
): Decision {
  if (policy === 'read-only') {
    if (!readOnly) return 'deny';

    return parent ? decideMcp(parent, readOnly) : 'ask';
  }

  if (readOnly) return 'allow';

  return policy === 'auto' || policy === 'yolo' ? 'allow' : 'ask';
}

/**
 * Changes to Boxy itself are asked about under every policy: a server started with a command runs outside the
 * sandbox. The host lets the user's own "yolo" threads skip the card, unless it's where they enter a key or sign in.
 * They don't touch the workspace, so "read-only" asks too rather than refusing.
 */
export function decideApp(): Decision {
  return 'ask';
}

/** Each command in a chain like `cd src && ls | head` is on the safe list, with no redirects or substitution. */
export function isSafe(cmd: string): boolean {
  const parts = commandParts(cmd)?.filter(Boolean);

  return !!parts?.length && parts.every(isSafeOne);
}

/**
 * The commands in a chain like `cd src && pnpm test | tail`, or null when it uses shell features (redirects,
 * substitution, subshells, background jobs) that could hide another command.
 */
export function commandParts(cmd: string): string[] | null {
  const {parts, unsafe} = scanCommand(cmd);

  return unsafe ? null : parts;
}

/** Why the "read-only" policy refuses `cmd`, told to the model so it can change the command rather than give up. */
export function execRefusal(command: string): string {
  const cmd = command.trim();

  if (chainParts(cmd).some(part => LOOP.test(part))) {
    return 'The "read-only" policy runs no shell loops (for, while, until). Run the commands one at a time instead; rg, grep, find and fs.search inside run_script take many files in one call.';
  }

  const parts = commandParts(cmd);

  if (!parts) {
    return 'The "read-only" policy runs no command with redirects, substitution, subshells or background jobs (> < ` $ ( ) &). Run it without them; discarding output with 2>/dev/null or >/dev/null is allowed.';
  }

  const refused = parts.filter(part => part && !isSafeOne(part));

  return `The "read-only" policy runs only commands that read: cd, ls, cat, head, tail, wc, rg, grep, find (without -exec or -delete), jq, sort, sed (without -i or w), xargs wc/ls/cat/grep, git status/diff/log/show/grep, curl (GET/HEAD only, without writing files or sending data) and the like. Not allowed here: ${refused.map(p => `\`${p}\``).join(', ')}. Use fs.read, fs.list and fs.search inside run_script for anything else.`;
}

/**
 * The commands in a chain, split on `&&`, `||`, `;`, `|` and newlines outside quotes, whatever else the text holds.
 * Redirects to /dev/null are left out.
 */
export function chainParts(cmd: string): string[] {
  return scanCommand(cmd).parts;
}

// Git global options that take a separate value argument before the subcommand.
const GIT_GLOBAL_VALUED = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

function isDangerousWords([rawName, ...args]: string[]): boolean {
  if (!rawName) return false;
  const slash = rawName.lastIndexOf('/');
  const name = slash >= 0 ? rawName.slice(slash + 1) : rawName;

  if (name === 'sudo' || name === 'mkfs' || name.startsWith('mkfs.'))
    return true;

  if (name === 'rm') {
    let recursive = false;
    let force = false;

    for (const a of args) {
      if (a === '--') break;
      if (a === '--recursive' || /^-[^-]*[rR]/.test(a)) recursive = true;
      if (a === '--force' || /^-[^-]*f/.test(a)) force = true;
    }

    return recursive && force;
  }

  if (name === 'git') {
    let i = 0;

    while (i < args.length) {
      const a = args[i] ?? '';
      if (!a.startsWith('-')) break;
      i += GIT_GLOBAL_VALUED.has(a) ? 2 : 1;
    }

    const sub = args[i];
    const rest = args.slice(i + 1);
    if (sub === 'push') return true;
    if (sub === 'reset') return rest.some(a => a === '--hard');
    if (sub === 'clean')
      return rest.some(a => a === '--force' || /^-[^-]*f/.test(a));

    return false;
  }

  if (name === 'chmod')
    return args.some(a => a === '--recursive' || /^-[^-]*R/.test(a));

  if (name === 'dd') return args.some(a => a.startsWith('if='));

  return false;
}

export const isDangerous = (cmd: string): boolean =>
  DANGEROUS_COMMANDS.some(re => re.test(cmd)) ||
  chainParts(cmd).some(part => isDangerousWords(shellWords(part)));

/** One command (no chain) only reads: it's on the safe list, without options that write or run something. */
export function isSafeOne(cmd: string): boolean {
  return safeWords(shellWords(cmd));
}

function safeWords([name, ...args]: string[]): boolean {
  if (!name) return false;
  // `--output` writes a file wherever it appears: `git diff`, `git log`, GNU `sort`.
  if (args.some(a => longOption(a, 'output'))) return false;
  if (name === 'cd') return true;
  if (args.some(a => UNSAFE_OPTIONS.test(a))) return false;
  if (SAFE_COMMANDS.has(name)) return true;
  const check = Object.hasOwn(CHECKED_COMMANDS, name)
    ? CHECKED_COMMANDS[name]
    : undefined;

  return check?.(args) ?? false;
}

/**
 * `a` is one of the long options `names`, or a prefix of one (`--outp=x`, `--o`), the way getopt_long and git read
 * them. A prefix of several counts too: the program refuses it as ambiguous, so nothing is lost.
 */
function longOption(a: string, ...names: string[]): boolean {
  if (!a.startsWith('--') || a.length < 3) return false;
  const eq = a.indexOf('=');
  const given = a.slice(2, eq < 0 ? undefined : eq);

  return given.length > 0 && names.some(n => n.startsWith(given));
}

/** One of `writes`' options, short or long (by any prefix). */
const anyOf =
  (writes: {short: RegExp; long: string[]}) =>
  (a: string): boolean =>
    writes.short.test(a) || longOption(a, ...writes.long);

/**
 * `xargs` running a command that's safe whatever arguments it gets (wc, ls, grep...): what it adds comes from its
 * input, which the policy can't see. Not -p, which waits for an answer that never comes.
 */
function isReadOnlyXargs(args: string[]): boolean {
  let i = 0;

  for (; i < args.length; i++) {
    const a = args[i] ?? '';

    if (a === '--') {
      i++;
      break;
    }

    if (!a.startsWith('-') || a === '-') break;
    if (a.startsWith('--')) return false;

    for (let j = 1; j < a.length; j++) {
      const flag = a[j] ?? '';
      if ('0trxo'.includes(flag)) continue;
      if (!'nLIJPsERSd'.includes(flag)) return false;
      if (j === a.length - 1) i++;
      break;
    }
  }

  const [name, ...rest] = args.slice(i);

  return !name || (XARGS_COMMANDS.has(name) && safeWords([name, ...rest]));
}

/** How many operands (not options, nor the values of `valued` options) `args` holds. */
function operands(args: string[], valued: RegExp): number {
  let n = 0;

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';

    if (a === '--') return n + args.length - i - 1;
    if (valued.test(a)) i++;
    else if (!a.startsWith('-') || a === '-') n++;
  }

  return n;
}

/**
 * `git status`, `git log` and the like; `git branch` and `git tag` only when they list, `git grep` without opening a
 * pager.
 */
function isReadOnlyGit(args: string[]): boolean {
  let i = 0;

  // `-C <dir>` is a `cd`; `-c` (config) isn't allowed, since it can set a pager or hook.
  while (
    ['--no-pager', '-P', '--no-optional-locks', '-C'].includes(args[i] ?? '')
  )
    i += args[i] === '-C' ? 2 : 1;
  const sub = args[i];
  const rest = args.slice(i + 1);

  if (!sub) return false;
  if (GIT_READ_COMMANDS.has(sub)) return true;
  if (sub === 'grep')
    return !rest.some(
      a => /^-[^-]*O/.test(a) || longOption(a, 'open-files-in-pager'),
    );
  const writes = GIT_LIST_WRITES.get(sub);

  if (!writes || rest.some(anyOf(writes))) return false;

  // A name without --list creates a branch or tag.
  return (
    rest.some(a => GIT_LISTS.test(a)) || operands(rest, GIT_LIST_VALUED) === 0
  );
}

/** sed printing what it reads: no -i or script file, nor a `w`, `W` or `e` command, or `s///w` or `s///e`. */
function isReadOnlySed(args: string[]): boolean {
  const opts: SedOptions = {scripts: [], rest: []};

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const next = () => args[++i] ?? '';

    if (a === '--') {
      opts.rest.push(...args.slice(i + 1));
      break;
    }

    if (!a.startsWith('-') || a === '-') opts.rest.push(a);
    else if (
      // BSD sed reads no options after the first operand: its script in `sed 'w x' -e p` is `w x`.
      opts.rest.length ||
      !(a.startsWith('--') ? sedLongOption : sedShortOptions)(a, opts, next)
    )
      return false;
  }

  const scripts = opts.scripts.length ? opts.scripts : opts.rest.slice(0, 1);

  return scripts.length > 0 && scripts.every(sedScriptReads);
}

interface SedOptions {
  scripts: string[];
  rest: string[];
}

/** One of sed's long options; false for one that writes (--in-place), reads a script file, or isn't known. */
function sedLongOption(
  a: string,
  opts: SedOptions,
  next: () => string,
): boolean {
  const eq = a.indexOf('=');
  const name = eq < 0 ? a : a.slice(0, eq);
  const value = eq < 0 ? undefined : a.slice(eq + 1);

  if (name === '--quiet' || name === '--silent') return true;
  if (name === '--expression') opts.scripts.push(value ?? next());
  else if (name === '--line-length') {
    if (value === undefined) next();
  } else return SED_FLAGS.has(name);

  return true;
}

/**
 * A cluster of sed's short options like `-nE` or `-ne 'p'`; false for -i, -f or one that isn't known, and for -l, which
 * takes a value in GNU sed but not in BSD sed.
 */
function sedShortOptions(
  a: string,
  opts: SedOptions,
  next: () => string,
): boolean {
  for (let j = 1; j < a.length; j++) {
    const flag = a[j] ?? '';

    if (flag === 'e') {
      opts.scripts.push(a.slice(j + 1) || next());

      return true;
    }

    if (!'nErsuz'.includes(flag)) return false;
  }

  return true;
}

/**
 * A sed script with no command that writes a file or runs one. Anything it can't follow counts as unsafe: that goes for
 * what spans lines too (a pattern with a line break, the text of a, i and c), as BSD and GNU sed end it differently.
 */
function sedScriptReads(s: string): boolean {
  let i = 0;

  // Moves past text on this line ending at an unescaped `delim`, `i` starting just after the opening one.
  const past = (delim: string): boolean => {
    const start = i;
    while (i < s.length && s[i] !== delim) i += s[i] === '\\' ? 2 : 1;
    if (i >= s.length) return false;
    i++;

    return !s.slice(start, i).includes('\n');
  };

  // BSD sed reads a delimiter inside [...] as part of the set, GNU sed as the regex's end. Only sets that both read the
  // same way are followed.
  const pastRegex = (delim: string): boolean => {
    const start = i;

    return past(delim) && SED_REGEX.test(s.slice(start, i - 1));
  };

  const toLineEnd = (also = '') => {
    while (i < s.length && s[i] !== '\n' && !also.includes(s[i] ?? '')) i++;
  };

  while (i < s.length) {
    const c = s[i] ?? '';

    // Line numbers, ranges, braces, and commands that only print, edit the pattern or hold space, or quit.
    if (/[\s;{}!,~+$\dpPdDnNgGhHxlLqQz=F]/.test(c)) {
      i++;
    } else if (c === '/' || c === '\\') {
      // An address: /re/ or \cREc, maybe followed by I or M.
      if (c === '\\') i++;
      const delim = s[i++];
      if (!delim || !pastRegex(delim)) return false;
      while (s[i] === 'I' || s[i] === 'M') i++;
    } else if (c === 's' || c === 'y') {
      const delim = s[++i];
      if (!delim || delim === '\\' || delim === '\n') return false;
      i++;
      if (!(c === 's' ? pastRegex : past)(delim) || !past(delim)) return false;

      // The s command's flags, maybe with spaces between; `w file` writes and `e` runs the pattern space.
      while (c === 's' && /\w|[^\S\n]/.test(s[i] ?? '')) {
        if (s[i] === 'w' || s[i] === 'e') return false;
        i++;
      }
    } else if ('rR#'.includes(c)) {
      // A file to read or a comment: always ends at the newline (a trailing \ never escapes it).
      i++;
      toLineEnd();
    } else if ('btT:v'.includes(c)) {
      i++;
      toLineEnd(';}');
    } else {
      // w, W and e write or run something, and a, i and c take text; anything else is unknown.
      return false;
    }
  }

  return true;
}

/**
 * `curl` reading HTTP(S) URLs with GET/HEAD/OPTIONS to stdout: allowlisted flags only, no file output (except
 * `-o /dev/null`), no request bodies (-d/-F/-T/--json), no config files (-K), and no non-HTTP schemes (file:, ftp:).
 */
function isReadOnlyCurl(args: string[]): boolean {
  const state = {urls: 0};

  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    const next = () => args[++i];

    if (a === '--') {
      for (const rest of args.slice(i + 1)) {
        if (!isCurlHttpUrl(rest)) return false;
        state.urls++;
      }

      break;
    }

    if (!a.startsWith('-')) {
      if (!isCurlHttpUrl(a)) return false;
      state.urls++;
    } else if (
      a === '-' ||
      !(a.startsWith('--') ? curlLongOption : curlShortOptions)(a, state, next)
    ) {
      return false;
    }
  }

  return state.urls > 0;
}

function curlLongOption(
  a: string,
  state: {urls: number},
  next: () => string | undefined,
): boolean {
  const eq = a.indexOf('=');
  const name = eq < 0 ? a : a.slice(0, eq);
  const inline = eq < 0 ? undefined : a.slice(eq + 1);

  if (CURL_FLAGS.has(name)) return inline === undefined;
  if (!CURL_VALUED_LONG.has(name)) return false;

  const value = inline ?? next();
  if (!value) return false;
  if (name === '--request') return CURL_READ_METHODS.has(value.toUpperCase());
  if (name === '--header') return !value.startsWith('@');
  if (name === '--write-out') return isPlainWriteOut(value);

  if (name === '--url') {
    // From curl 8.13, `--url @file` reads URLs from a file and saves each one.
    if (value.startsWith('@') || !isCurlHttpUrl(value)) return false;
    state.urls++;
  }

  return true;
}

function curlShortOptions(
  a: string,
  _state: {urls: number},
  next: () => string | undefined,
): boolean {
  // Short option cluster like `-sSL`, `-sLo /dev/null`, `-XGET`.
  for (let j = 1; j < a.length; j++) {
    const flag = a[j] ?? '';

    if ('sSLiIfvkg46NG'.includes(flag)) continue;

    if ('HAemwrXo'.includes(flag)) {
      const value = a.slice(j + 1) || next();
      if (!value) return false;
      if (flag === 'X') return CURL_READ_METHODS.has(value.toUpperCase());
      if (flag === 'o') return value === '/dev/null';
      if (flag === 'H') return !value.startsWith('@');
      if (flag === 'w') return isPlainWriteOut(value);

      return true;
    }

    return false;
  }

  return true;
}

/** A curl --write-out format that only prints: not one read from a file, nor with `%output{file}`, which writes one. */
function isPlainWriteOut(format: string): boolean {
  return !format.startsWith('@') && !format.includes('%output');
}

function isCurlHttpUrl(url: string): boolean {
  if (!url) return false;
  if (/^https?:\/\//i.test(url)) return true;

  // Without a scheme, curl defaults to HTTP; allow host[:port][/...] but reject other schemes like file:, ftp:, gopher:.
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return /^[a-z0-9.-]+:\d+(\/|$)/i.test(url);
  }

  return true;
}
