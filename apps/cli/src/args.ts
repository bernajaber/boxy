import {resolve} from 'node:path';
import {parseArgs} from 'node:util';

export type OutputFormat = 'text' | 'json' | 'stream-json';
type CliPolicy = 'yolo' | 'auto' | 'ask' | 'read-only';

/** What `boxy` was asked to do: `run` is `-p`, `chat` the interactive prompt, the rest subcommands. */
type CliCommand =
  | 'run'
  | 'chat'
  | 'threads'
  | 'resume'
  | 'bots'
  | 'mcp'
  | 'settings'
  | 'login'
  | 'logout';

const SUBCOMMANDS = new Set<string>([
  'threads',
  'resume',
  'bots',
  'mcp',
  'settings',
  'login',
  'logout',
]);

function positiveInt(
  flag: string,
  raw: string | undefined,
): number | undefined {
  if (raw === undefined) return undefined;

  const parsed = Number(raw.replace(/_/g, ''));

  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flag} "${raw}". Expected a positive integer.`);
  }

  return parsed;
}

export interface CliOptions {
  help: boolean;
  version: boolean;
  command: CliCommand;
  /** What follows the subcommand, e.g. `set model x` for `boxy settings set model x`. */
  args: string[];
  prompt?: string;
  cwd: string;
  /** The thread's model, effort, policy and context limit; the app's when absent. */
  model?: string;
  /** Extra models available to spawn_agent in this ephemeral host. */
  enableModels?: string[];
  effort?: string;
  policy?: CliPolicy;
  /** Caps the thread's context window, like a thread's context limit in the app. */
  contextLimit?: number;
  maxSteps?: number;
  oneShot: boolean;
  ephemeral: boolean;
  reviewProfile?: boolean;
  mcpConfig?: string;
  skills?: {dir: string; selection?: string};
  exportSession?: string;
  usageFile?: string;
  output: OutputFormat;
  /** The data folder; else `WERK_DATA_DIR` / `LOOP_DATA_DIR`, else the app's. */
  dataDir?: string;
  /** Keep this run's data in the data folder even when signed in. */
  local: boolean;
  /** `boxy threads --all`: every project's threads. */
  all: boolean;
  /** `boxy login --server`: the account server; the app's when absent. */
  server?: string;
  /** `-p`: the endpoint `--model <provider>/<model>` is reached at, e.g. a proxy (Terminal-Bench). */
  baseUrl?: string;
}

const VALID_POLICIES = new Set<string>(['yolo', 'auto', 'ask', 'read-only']);
const VALID_OUTPUTS = new Set<string>(['text', 'json', 'stream-json']);
const VALID_EFFORTS = new Set<string>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export const HELP_TEXT = `Usage: boxy [options]                 Chat in this folder's workspace
       boxy -p "<prompt>" [options]    One run, then exit with its result
       boxy <command> [options]

Boxy in the terminal: the app's host, threads, settings and account.

Commands:
  threads [--all]             Recent threads in this folder's workspace (every workspace with --all)
  resume <id>                 Carry on a thread in the terminal
  bots                        List bots
  mcp                         List MCP servers
  mcp add <name> <url|command> [args...]
                              Add an MCP server
  mcp sign-in <name>          Sign in to an MCP server (prints the URL to open)
  settings                    Show settings
  settings set <key> <value>  Change one: model, effort, policy, context-limit, or
                              any other setting by its name (value as JSON)
  login [--server <url>]      Sign in to your Boxy account
  login <claude|chatgpt>      Connect a Claude or ChatGPT subscription
  logout                      Sign out

Options:
  -p, --prompt <text>         Prompt to run (reads stdin when omitted and piped)
  --cwd <dir>                 Workspace folder (default: current directory)
  --model <name>              The thread's model, by name or id (default: WERK_MODEL, else the app's);
                              -p adds a <provider>/<model> it doesn't have, keyed by the
                              provider's env var (e.g. ANTHROPIC_API_KEY)
  --enable-model <provider/model>
                              --ephemeral only: make another model available to spawn_agent
                              (repeatable; with --base-url use the same provider as --model)
  --effort <level>            Reasoning effort: low | medium | high | xhigh | max
  --policy <mode>             Approval policy: yolo | auto | ask | read-only (default: the app's)
  --context-limit <tokens>    Cap the thread's context window (default: the model's)
  --one-shot                  -p: skip automatic titling and final memory observation
  --ephemeral                 -p: no saved session (implies --local --one-shot)
  --review-profile            Compact review tools and context (requires --ephemeral --policy read-only)
  --skills-dir <path>         --ephemeral only: trusted staged skill folders
  --skills <json>             Select [{name,required}] from --skills-dir (default: all)
  --mcp-config <path>         --ephemeral only: exclusive trusted MCP grants (default: none)
  --max-steps <count>         -p: limit this turn to 1–10,000 model steps
  --export-session <path>     -p: save a redacted .loopthread for desktop import
  --usage-file <path>         -p: save each model call as usage JSONL
  --output <format>           -p output: text | json | stream-json (default: text)
  --base-url <url>            -p: reach --model <provider>/<model> at this endpoint (a proxy);
                              use --ephemeral or a fresh --data-dir to avoid saving it in the app
  --data-dir <dir>            Data folder (default: WERK_DATA_DIR, else the app's)
  --local                     Keep data in the data folder even when signed in
  --version                   Show the version
  -h, --help                  Show this help
`;

/** Parses CLI flags from argv (without the leading node and script paths). */
export function parseCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  defaultCwd: string = process.cwd(),
): CliOptions {
  const {values, positionals} = parseArgs({
    args: [...argv],
    allowPositionals: true,
    allowNegative: true,
    options: {
      help: {type: 'boolean', short: 'h', default: false},
      version: {type: 'boolean', default: false},
      prompt: {type: 'string', short: 'p'},
      cwd: {type: 'string'},
      model: {type: 'string'},
      'enable-model': {type: 'string', multiple: true},
      effort: {type: 'string'},
      policy: {type: 'string'},
      'context-limit': {type: 'string'},
      'one-shot': {type: 'boolean', default: false},
      ephemeral: {type: 'boolean', default: false},
      'review-profile': {type: 'boolean'},
      'skills-dir': {type: 'string', multiple: true},
      skills: {type: 'string', multiple: true},
      'mcp-config': {type: 'string', multiple: true},
      'max-steps': {type: 'string'},
      'export-session': {type: 'string'},
      'usage-file': {type: 'string'},
      output: {type: 'string', default: 'text'},
      'data-dir': {type: 'string'},
      local: {type: 'boolean', default: false},
      all: {type: 'boolean', default: false},
      server: {type: 'string'},
      'base-url': {type: 'string'},
    },
  });

  const cwd = resolve(defaultCwd, values.cwd ?? '.');
  const [first, ...rest] = positionals;
  const sub = first !== undefined && SUBCOMMANDS.has(first) && !values.prompt;
  const prompt =
    values.prompt ??
    (!sub && positionals.length > 0 ? positionals.join(' ') : undefined);

  const command: CliCommand = sub
    ? (first as CliCommand)
    : prompt !== undefined
      ? 'run'
      : 'chat';

  const policy = values.policy;

  if (policy !== undefined && !VALID_POLICIES.has(policy)) {
    throw new Error(
      `Invalid --policy "${policy}". Expected one of: yolo, auto, ask, read-only.`,
    );
  }

  const output = values.output ?? 'text';

  if (!VALID_OUTPUTS.has(output)) {
    throw new Error(
      `Invalid --output "${output}". Expected one of: text, json, stream-json.`,
    );
  }

  const effort = values.effort;

  if (effort !== undefined && !VALID_EFFORTS.has(effort)) {
    throw new Error(
      `Invalid --effort "${effort}". Expected one of: low, medium, high, xhigh, max.`,
    );
  }

  const contextLimit = positiveInt('--context-limit', values['context-limit']);

  const runPath = (flag: 'skills-dir' | 'mcp-config') => {
    const paths = values[flag];
    if (!paths) return;
    if (!values.ephemeral || paths.length !== 1 || !paths[0]?.trim())
      throw new Error(`--${flag} requires --ephemeral and exactly one path.`);

    return resolve(defaultCwd, paths[0]);
  };

  const enableModels = values['enable-model'];

  if (enableModels) {
    if (!values.ephemeral)
      throw new Error('--enable-model requires --ephemeral.');
    const parent = values.model || env.WERK_MODEL || env.LOOP_MODEL;
    const qualified = /^[\w.-]+(?:\/[^/\s]+)+$/;
    if (!parent || !qualified.test(parent))
      throw new Error(
        '--enable-model needs --model or WERK_MODEL in provider/model form.',
      );

    for (const model of enableModels) {
      if (!qualified.test(model))
        throw new Error('Invalid --enable-model. Expected provider/model.');
      if (values['base-url'] && model.split('/')[0] !== parent.split('/')[0])
        throw new Error(
          '--enable-model must use the same provider as --model with --base-url.',
        );
    }
  }

  const mcpConfig = runPath('mcp-config');
  const dir = runPath('skills-dir');
  if (values.skills && (!dir || values.skills.length !== 1))
    throw new Error('Use --skills once with --ephemeral and --skills-dir.');

  if (values['review-profile'] && (!values.ephemeral || policy !== 'read-only'))
    throw new Error(
      '--review-profile requires --ephemeral --policy read-only.',
    );

  if (values.ephemeral) {
    if (sub) throw new Error('--ephemeral requires -p or a piped prompt.');
    if (values['data-dir'] !== undefined)
      throw new Error('--ephemeral cannot be combined with --data-dir.');
    if (values.server !== undefined)
      throw new Error('--ephemeral cannot be combined with --server.');
  }

  const dataDir = values.ephemeral
    ? undefined
    : (values['data-dir'] ?? env.WERK_DATA_DIR ?? env.LOOP_DATA_DIR);

  const maxSteps = positiveInt('--max-steps', values['max-steps']);
  if (maxSteps && maxSteps > 10_000)
    throw new Error('--max-steps cannot exceed 10,000.');

  const pathFor = (flag: 'export-session' | 'usage-file') => {
    const path = values[flag];
    if (path === undefined) return undefined;
    if (!path.trim()) throw new Error(`--${flag} needs a file path.`);

    return resolve(defaultCwd, path);
  };

  const exportSession = pathFor('export-session');
  const usageFile = pathFor('usage-file');
  if (usageFile && usageFile === exportSession)
    throw new Error('--usage-file and --export-session need different paths.');

  return {
    help: values.help,
    version: values.version,
    command,
    args: sub ? rest : [],
    ...(prompt !== undefined && {prompt}),
    cwd,
    ...(values.model && {model: values.model}),
    ...(enableModels && {enableModels}),
    ...(effort && {effort}),
    ...(policy && {policy: policy as CliPolicy}),
    ...(contextLimit && {contextLimit}),
    oneShot: values.ephemeral || values['one-shot'],
    ephemeral: values.ephemeral,
    ...(values['review-profile'] && {reviewProfile: true}),
    ...(dir && {skills: {dir, selection: values.skills?.[0]}}),
    ...(mcpConfig && {mcpConfig}),
    maxSteps,
    exportSession,
    usageFile,
    output: output as OutputFormat,
    ...(dataDir && {dataDir: resolve(defaultCwd, dataDir)}),
    local: values.ephemeral || values.local,
    all: values.all,
    ...(values.server && {server: values.server}),
    ...(values['base-url'] && {baseUrl: values['base-url']}),
  };
}
