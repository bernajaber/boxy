import type {AgentSession} from '@n8n-werk/protocol/host-api/agent-sessions';

type TimeBucket = 'Today' | 'Yesterday' | 'Earlier this week' | 'Older';

export interface SessionGroup {
  bucket: TimeBucket;
  sessions: AgentSession[];
}

const BUCKET_ORDER: TimeBucket[] = [
  'Today',
  'Yesterday',
  'Earlier this week',
  'Older',
];

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/** Shortens a session cwd to its last two path segments so it fits on a single metadata line. */
export function shortCwd(cwd: string | null): string | null {
  if (!cwd) return null;
  const parts = cwd
    .replace(/[\\/]+$/, '')
    .split(/[\\/]+/)
    .filter(Boolean);

  if (parts.length === 0) return cwd;
  if (parts.length <= 2) return parts.join('/');

  return parts.slice(-2).join('/');
}

/** Classifies a timestamp into a human-scannable time bucket relative to `now`. */
function timeBucketFor(iso: string, now: Date = new Date()): TimeBucket {
  const ts = new Date(iso).getTime();
  if (Number.isNaN(ts)) return 'Older';

  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  ).getTime();

  if (ts >= startOfToday) return 'Today';
  if (ts >= startOfToday - MS_PER_DAY) return 'Yesterday';
  if (ts >= startOfToday - 6 * MS_PER_DAY) return 'Earlier this week';

  return 'Older';
}

/** Groups sessions (preserving their input order) into non-empty chronological time buckets. */
export function groupSessionsByTime(
  sessions: AgentSession[],
  now: Date = new Date(),
): SessionGroup[] {
  const byBucket = new Map<TimeBucket, AgentSession[]>();

  for (const session of sessions) {
    const bucket = timeBucketFor(session.updatedAt, now);
    const list = byBucket.get(bucket) ?? [];
    list.push(session);
    byBucket.set(bucket, list);
  }

  return BUCKET_ORDER.flatMap(bucket => {
    const list = byBucket.get(bucket);

    return list && list.length > 0 ? [{bucket, sessions: list}] : [];
  });
}
