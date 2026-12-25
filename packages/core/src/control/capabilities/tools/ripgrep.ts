import type {Sandbox} from '../../../execution/sandbox.ts';

/** How ripgrep reports a path the user may not read: EPERM, EACCES, or access denied on Windows. */
const UNREADABLE = /\(os error (?:1|13|5)\)$/;
const MAX_NAMED = 10;

/**
 * Runs ripgrep. It exits with 2 both when it can't do what was asked, given back as `error`, and when it did but some
 * paths couldn't be read: those are `skipped`, and what it found elsewhere still counts.
 */
export async function ripgrep(
  sandbox: Sandbox,
  args: readonly string[],
  opts: {cwd: string; signal: AbortSignal},
): Promise<{stdout: string; skipped: string[]; error?: string}> {
  const {exitCode, stdout, stderr} = await sandbox.run('rg', args, opts);
  // 1 is "nothing matched".
  if (exitCode === 0 || exitCode === 1) return {stdout, skipped: []};

  const skipped = stderr
    .split('\n')
    .filter(Boolean)
    .map(line => line.replace(/^rg: (?:\.[\\/](?!:))?/, ''));

  if (
    exitCode === 2 &&
    (stdout || (skipped.length && skipped.every(s => UNREADABLE.test(s))))
  )
    return {
      stdout,
      // A user's ripgrep config can hold back its messages.
      skipped: skipped.length ? skipped : ['some paths, unnamed by ripgrep'],
    };

  return {
    stdout: '',
    skipped: [],
    error: stderr.trim() || `ripgrep exited with code ${exitCode}`,
  };
}

/** One line that says what results leave out. */
export function incompleteNote(skipped: readonly string[]): string {
  const more = skipped.length - MAX_NAMED;

  return `[Results are incomplete. Not covered: ${skipped.slice(0, MAX_NAMED).join('; ')}${more > 0 ? `; and ${more} more` : ''}]`;
}
