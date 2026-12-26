/** Model API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, …) are for n8n Werk, not for the commands the agent runs. */
const MODEL_KEY = /_API_KEY$/i;

/**
 * The URLs of Boxy's own database: `N8N_WERK_LOCAL_PG_URL` / `N8N_LOOP_LOCAL_PG_URL` for the local cluster and
 * `*_DATABASE_URL` for an external one, under the names Boxy reads (the older `N8N_LOOP_`/`ROKURA_` ones included).
 * They carry the login for Boxy's database, which a command never needs, so they stay out of its environment rather
 * than letting a command read one and connect. A project's own `DATABASE_URL` is left alone; a command may need it.
 */
const DATABASE_KEY =
  /^(?:N8N_WERK|N8N_LOOP|ROKURA)_(?:LOCAL_PG|DATABASE)_URL$/i;

/**
 * Drops only the URLs of Boxy's own database. For a child that legitimately keeps the rest of the environment - a
 * user's workspace script that may need a model API key from their shell - but must never be handed Boxy's own
 * database login.
 */
export function withoutDatabaseUrls(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !DATABASE_KEY.test(name)),
  );
}

export function commandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) => !MODEL_KEY.test(name) && !DATABASE_KEY.test(name),
    ),
  );
}

/** What a shell needs from the process it starts in: where programs are, who and where it is, its language. */
const MACHINE_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  // Windows essentials so child processes (PowerShell, Node, Git) work cleanly.
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'TEMP',
  'TMP',
  'PATHEXT',
]);

/**
 * The environment for commands and shells on a machine that serves other people too (the cloud server's stand-in
 * machines): only the names above and the locale, plus `extra`. Everything else the server was started with (its
 * database URL, secret key, sign-in secrets) stays out, rather than being stripped by name after the fact.
 */
export function machineEnv(
  env: NodeJS.ProcessEnv,
  extra: Record<string, string> = {},
): Record<string, string> {
  const out: Record<string, string> = {};

  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase();
    if (
      value !== undefined &&
      (MACHINE_ENV.has(upper) || upper.startsWith('LC_'))
    )
      out[name] = value;
  }

  return {...out, ...extra};
}
