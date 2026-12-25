/** Model API keys (ANTHROPIC_API_KEY, OPENAI_API_KEY, …) are for n8n Werk, not for the commands the agent runs. */
const MODEL_KEY = /_API_KEY$/i;

export function commandEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !MODEL_KEY.test(name)),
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
