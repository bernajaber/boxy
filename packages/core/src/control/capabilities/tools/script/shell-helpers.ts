const SAFE_SHELL_TOKEN = /^[\w@%+=:,./-]+$/;

/** Quotes a single argv element for POSIX shells, leaving safe barewords unquoted. */
export function shellQuoteArg(arg: string): string {
  if (arg.length > 0 && SAFE_SHELL_TOKEN.test(arg)) return arg;

  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Converts a `sh()` command string or argv array into a shell command string. */
export function normalizeShellCommand(
  command: string | readonly string[],
): string {
  if (typeof command === 'string') return command;

  if (!Array.isArray(command) || command.length === 0) {
    throw new Error(
      'sh() expects a command string or a non-empty string[] argv.',
    );
  }

  return command
    .map((arg, index) => {
      if (typeof arg !== 'string') {
        throw new TypeError(`sh() argv[${index}] must be a string.`);
      }

      return shellQuoteArg(arg);
    })
    .join(' ');
}

const COMMAND_FOOTER_RE =
  /\n\n\[(?:exit code -?\d+|timed out|stopped)\]((?:\n\[(?:The sandbox|Next time,)[^\]]*\])*)\s*$/;

/** Strips the trailing `run_command` footer while extracting any sandbox-denial hint into a separate field. */
export function parseCommandFooter(raw: string): {
  output: string;
  sandboxHint?: string;
} {
  const match = COMMAND_FOOTER_RE.exec(raw);

  if (!match) {
    return {output: raw === '(no output)' ? '' : raw};
  }

  const hints = match[1] ?? '';
  const sandboxMatch = /\[(The sandbox[^\]]*)\]/.exec(hints);
  const stripped = raw.slice(0, match.index);

  return {
    output: stripped === '(no output)' ? '' : stripped,
    ...(sandboxMatch?.[1] ? {sandboxHint: sandboxMatch[1]} : {}),
  };
}
