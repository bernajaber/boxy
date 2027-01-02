import {z} from 'zod';

/**
 * What a permission rule matches, one shape per kind of action the agent asks about:
 * - `exec`: a shell command. `pnpm test` matches that command only; `pnpm test *` also matches it with anything after.
 *   An allow rule with `outsideSandbox` also lets it run outside the sandbox; one without never does.
 * - `write`: a file path in the workspace, as a glob: `*` within a folder, `**` across folders, e.g. `docs/**`.
 * - `mcp`: a server's tool, or all of its tools with `*`.
 * - `external`: an absolute folder outside the workspace, and everything in it, in `project` only (every project when
 *   absent). Allowed folders of a project are open to its threads from the start, shell commands included.
 * - `app`: a kind of change to Boxy's own setup. For memory, `scope` narrows it to one kind of memory, e.g. the
 *   user's own, so the agent can keep personal preferences without asking while project facts still ask.
 */
export const RuleMatch = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('exec'),
    command: z.string().trim().min(1).max(500),
    outsideSandbox: z.boolean().optional(),
  }),
  z.object({kind: z.literal('write'), path: z.string().trim().min(1).max(500)}),
  z.object({
    kind: z.literal('mcp'),
    server: z.string().min(1).max(100),
    tool: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal('external'),
    directory: z.string().trim().min(1).max(1000),
    workspace: z.string().min(1).max(200).optional(),
  }),
  z.object({
    kind: z.literal('app'),
    domain: z.string().min(1).max(100),
    scope: z
      .enum(['user', 'repo', 'workspace', 'system', 'team', 'org'])
      .optional(),
  }),
]);
export type RuleMatch = z.infer<typeof RuleMatch>;

/**
 * A saved answer to an approval, so the agent doesn't ask again. `deny` rules win over `allow` rules, and both are
 * checked after the approval policy: `allow` only skips a question the policy would ask (it never lifts "read-only"),
 * `deny` refuses even what the policy would allow.
 */
export const PermissionRule = z.object({
  decision: z.enum(['allow', 'deny']),
  match: RuleMatch,
});
export type PermissionRule = z.infer<typeof PermissionRule>;

export const MAX_REMEMBERED_RULES = 5;

/** A rule as one line, e.g. "Run `pnpm test *`". */
export function describeRule(rule: PermissionRule): string {
  const m = rule.match;

  switch (m.kind) {
    case 'exec':
      return m.outsideSandbox
        ? `Run \`${m.command}\` outside the sandbox`
        : `Run \`${m.command}\``;
    case 'write':
      return `Write \`${m.path}\``;
    case 'mcp':
      return m.tool === '*' ? `Any ${m.server} tool` : `${m.server}: ${m.tool}`;
    case 'external':
      return `Use files in \`${m.directory}\``;
    case 'app':
      if (m.domain === 'memory')
        return m.scope === 'user'
          ? 'Remember things about you'
          : m.scope
            ? 'Remember things about this workspace'
            : 'Change long-term memory';

      return `Change Boxy's ${m.domain} settings`;
  }
}

/** The rules that apply in a project: all but the folder rules saved for other projects. */
export const rulesForWorkspace = (
  rules: readonly PermissionRule[],
  workspaceId: string,
): PermissionRule[] =>
  rules.filter(
    r =>
      r.match.kind !== 'external' ||
      !r.match.workspace ||
      r.match.workspace === workspaceId,
  );

/** The folders outside the workspace a project's threads may always use. */
export const allowedFolders = (
  rules: readonly PermissionRule[],
  workspaceId: string,
): string[] => {
  const scoped = rulesForWorkspace(rules, workspaceId);
  const denied = scoped.filter(
    r => r.decision === 'deny' && r.match.kind === 'external',
  );

  return scoped.flatMap(r => {
    if (r.decision !== 'allow' || r.match.kind !== 'external') return [];
    const dir = r.match.directory;
    const isDenied = denied.some(d => {
      if (d.match.kind !== 'external') return false;
      const denyDir = d.match.directory;

      return (
        dir === denyDir ||
        dir.startsWith(denyDir.endsWith('/') ? denyDir : `${denyDir}/`)
      );
    });

    return isDenied ? [] : [dir];
  });
};

export const sameRule = (a: PermissionRule, b: PermissionRule): boolean => {
  if (a.decision !== b.decision || a.match.kind !== b.match.kind) return false;
  const left = a.match;
  const right = b.match;

  switch (left.kind) {
    case 'exec':
      return (
        right.kind === 'exec' &&
        left.command === right.command &&
        Boolean(left.outsideSandbox) === Boolean(right.outsideSandbox)
      );
    case 'write':
      return right.kind === 'write' && left.path === right.path;
    case 'mcp':
      return (
        right.kind === 'mcp' &&
        left.server === right.server &&
        left.tool === right.tool
      );
    case 'external':
      return (
        right.kind === 'external' &&
        left.directory === right.directory &&
        left.workspace === right.workspace
      );
    case 'app':
      return (
        right.kind === 'app' &&
        left.domain === right.domain &&
        left.scope === right.scope
      );
  }
};
