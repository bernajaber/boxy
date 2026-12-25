/** Splits a command line on spaces, keeping quoted parts together. A backslash has no meaning, as in a Windows path. */
export function splitCommand(line: string): string[] {
  const parts = [...line.matchAll(/(?:"[^"]*"|'[^']*'|\S)+/g)].map(m =>
    m[0].replace(
      /"([^"]*)"|'([^']*)'/g,
      (_, double?: string, single?: string) => double ?? single ?? '',
    ),
  );

  if (parts.length === 0)
    throw new Error('Enter the command that starts the server.');

  return parts;
}

/** The command line `splitCommand` reads back as exactly these parts. */
export function joinCommand(command: string, args: string[] = []): string {
  return [command, ...args]
    .map(p => {
      if (p && !/[\s"']/.test(p)) return p;
      if (!p.includes('"')) return `"${p}"`;

      return `'${p.replaceAll("'", `'"'"'`)}'`;
    })
    .join(' ');
}

/** The first of `names` another server already uses. The edited server may keep its own name, `current`. */
export function clashingName(
  names: readonly string[],
  taken: readonly string[],
  current?: string,
): string | undefined {
  return names.find(n => n !== current && taken.includes(n));
}
