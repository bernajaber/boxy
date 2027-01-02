import type {
  PendingAction,
  PermissionRule,
  RuleMatch,
} from '@n8n-werk/protocol';
import {MAX_REMEMBERED_RULES} from '@n8n-werk/protocol';

import {
  chainParts,
  commandParts,
  isDangerous,
  isSafeOne,
} from './approval-policy.ts';
import {shellWords} from './shell-scan.ts';

/** Saved rules, read on every check so a rule saved in one thread applies in the others at once. */
export interface Permissions {
  rules(): readonly PermissionRule[];
  /** Monotonic revision incremented on rule edits; pass to `remember` so deferred grants never overwrite newer edits to the same match. */
  revision?(): number;
  /** Saves rules the user chose with an approval ("don't ask again"). */
  remember?(rules: PermissionRule[], ifUnchangedSince?: number): void;
}

/**
 * What the saved rules say about an action: `deny` when any deny rule matches, `allow` when allow rules cover it all,
 * or null when they say nothing. Questions to the user never match.
 */
export function checkRules(
  rules: readonly PermissionRule[],
  action: PendingAction,
): 'allow' | 'deny' | null {
  if (!rules.length) return null;
  const deny = rules.filter(r => r.decision === 'deny').map(r => r.match);
  const allow = rules
    .filter(r => r.decision === 'allow')
    .map(r => r.match)
    // Running outside the sandbox needs a rule saved for that; a deny rule refuses a command either way.
    .filter(
      m =>
        action.kind !== 'exec' ||
        !action.outsideSandbox ||
        (m.kind === 'exec' && m.outsideSandbox),
    );

  if (action.kind === 'exec') {
    const cmd = action.command.trim();
    // Deny rules look at every command in the chain (both raw and unquoted words), even with shell features.
    const chain = chainParts(cmd);
    const all = [
      cmd.replace(/\s+/g, ' '),
      ...chain,
      ...chain.map(part => shellWords(part).join(' ')),
    ];

    if (all.some(part => deny.some(m => execMatches(m, part)))) return 'deny';
    const parts = commandParts(cmd);
    if (!parts) return null;

    // Each command is covered by a rule or is read-only, e.g. `cd web && pnpm test`.
    const covered = parts.every(
      part => isSafeOne(part) || allow.some(m => execMatches(m, part)),
    );

    return covered && parts.some(part => !isSafeOne(part)) ? 'allow' : null;
  }

  if (deny.some(m => matches(m, action, 'deny'))) return 'deny';
  if (allow.some(m => matches(m, action, 'allow'))) return 'allow';

  return null;
}

/**
 * The rules an approval card offers to save. A command gets one per command in its chain that isn't read-only, from
 * the program and its subcommand (`pnpm test *`); a risky one only as written. Commands with redirects or substitution
 * get none: a rule couldn't say what they'd allow.
 */
export function suggestRules(action: PendingAction): PermissionRule[] {
  const allow = (match: RuleMatch): PermissionRule => ({
    decision: 'allow',
    match,
  });

  switch (action.kind) {
    case 'exec': {
      const parts = commandParts(action.command.trim());
      if (!parts || parts.some(p => !p)) return [];
      const commands = [
        ...new Set(
          parts
            .filter(p => !isSafeOne(p))
            .map(p => (isDangerous(p) ? p : commandPrefix(p))),
        ),
      ];

      return commands.slice(0, MAX_REMEMBERED_RULES).map(command =>
        allow({
          kind: 'exec',
          command,
          ...(action.outsideSandbox && {outsideSandbox: true}),
        }),
      );
    }

    case 'write':
      return [allow({kind: 'write', path: normalizePath(action.path)})];
    case 'external':
      return [allow({kind: 'external', directory: action.directory})];
    case 'mcp':
      return [allow({kind: 'mcp', server: action.server, tool: action.tool})];
    case 'app':
      // A bot's own settings and new bots are asked about each time: a standing yes would let it widen its own reach.
      if (action.proposal.domain === 'bot') return [];

      if (action.proposal.domain === 'memory') {
        const scope = action.proposal.scope.kind;

        // A named project's memory always waits for the user in the memory inbox: there's no standing yes for it.
        // Otherwise memory is offered per scope: keeping preferences about the user is a different call from project
        // facts.
        return scope === 'group'
          ? []
          : [allow({kind: 'app', domain: 'memory', scope})];
      }

      return [allow({kind: 'app', domain: action.proposal.domain})];
    case 'question':
      return [];
  }
}

/** `pnpm test --watch` → `pnpm test *`; `pnpm run build` → `pnpm run build *`; `make` → `make *`. */
function commandPrefix(cmd: string): string {
  const words = cmd.split(' ');
  const keep = [words[0]!];
  const isWord = (w: string | undefined) =>
    w !== undefined && /^[a-z][\w:.-]*$/i.test(w);

  if (isWord(words[1])) {
    keep.push(words[1]!);
    if (['run', 'exec', 'x'].includes(words[1]!) && isWord(words[2]))
      keep.push(words[2]!);
  }

  return `${keep.join(' ')} *`;
}

function matches(
  m: RuleMatch,
  action: PendingAction,
  decision: 'allow' | 'deny' = 'allow',
): boolean {
  switch (m.kind) {
    case 'exec':
      return false;
    case 'write':
      return (
        action.kind === 'write' &&
        globRegExp(normalizePath(m.path)).test(normalizePath(action.path))
      );

    case 'external': {
      if (action.kind !== 'external') return false;
      const win =
        /^[a-zA-Z]:[\\/]|^\\\\/.test(m.directory) &&
        /^[a-zA-Z]:[\\/]|^\\\\/.test(action.directory);

      const normWin = (p: string) => {
        const normalized = p
          .replaceAll('\\', '/')
          .replace(/(?<!^[a-zA-Z]:)\/+$/, '');

        return decision === 'deny' ? normalized.toLowerCase() : normalized;
      };

      const dir = win ? normWin(action.directory) : action.directory;
      const ruleDir = win ? normWin(m.directory) : m.directory;

      return (
        dir === ruleDir ||
        dir.startsWith(ruleDir.endsWith('/') ? ruleDir : `${ruleDir}/`)
      );
    }

    case 'mcp':
      return (
        action.kind === 'mcp' &&
        action.server === m.server &&
        (m.tool === '*' || action.tool === m.tool)
      );
    case 'app':
      return (
        action.kind === 'app' &&
        action.proposal.domain === m.domain &&
        (!m.scope ||
          (action.proposal.domain === 'memory' &&
            sameMemoryKind(action.proposal.scope.kind, m.scope)))
      );
  }
}

/** Repo and project memory are the same thing to the user (this project's), whichever key it's stored under. */
const sameMemoryKind = (a: string, b: string) =>
  a === b || (a !== 'user' && b !== 'user');

/** `pnpm test` matches only itself; `pnpm test *` also matches it followed by anything. */
function execMatches(m: RuleMatch, cmd: string): boolean {
  if (m.kind !== 'exec' || !cmd) return false;
  const rule = m.command.trim().replace(/\s+/g, ' ');

  if (rule.endsWith(' *')) {
    const prefix = rule.slice(0, -2);

    return cmd === prefix || cmd.startsWith(`${prefix} `);
  }

  return cmd === rule;
}

const normalizePath = (p: string) => p.trim().replace(/^(\.\/)+/, '');

/** `*` within a folder, `**` across folders, `?` one character. */
function globRegExp(glob: string): RegExp {
  let re = '';

  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;

    if (c === '*' && glob[i + 1] === '*') {
      const slash = glob[i + 2] === '/';
      re += slash ? '(?:.*/)?' : '.*';
      i += slash ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }

  return new RegExp(`^${re}$`);
}
