const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Human-readable age since a thread was archived, e.g. "just now", "4h ago", "2 days ago". */
export function formatArchiveAge(archivedAt: number, now = Date.now()): string {
  const elapsed = Math.max(0, now - archivedAt);
  if (elapsed < MINUTE_MS) return 'just now';
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)}m ago`;
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)}h ago`;
  const days = Math.floor(elapsed / DAY_MS);

  return days === 1 ? '1 day ago' : `${days} days ago`;
}

/**
 * Human-readable countdown until auto-purge permanently deletes an archived thread, matching `ArchivePurger`'s
 * retention window. One in a worktree can outlive it, as long as there's unsaved work there. Returns `null` when
 * auto-purge is disabled (`retentionDays <= 0`).
 */
export function formatArchiveDeletion(
  archivedAt: number,
  retentionDays: number,
  now = Date.now(),
  inWorktree = false,
): string | null {
  if (retentionDays <= 0) return null;
  const remaining = archivedAt + retentionDays * DAY_MS - now;
  if (remaining <= 0)
    return inWorktree
      ? 'Scheduled for permanent deletion, unless its worktree has unsaved work'
      : 'Scheduled for permanent deletion';
  if (remaining < HOUR_MS) return 'Permanently deletes in <1h';
  if (remaining < DAY_MS)
    return `Permanently deletes in ${Math.ceil(remaining / HOUR_MS)}h`;
  const days = Math.ceil(remaining / DAY_MS);

  return days === 1
    ? 'Permanently deletes in 1 day'
    : `Permanently deletes in ${days} days`;
}
