import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  formatArchiveAge,
  formatArchiveDeletion,
} from '../src/renderer/src/lib/archive-time.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

describe('formatArchiveAge', () => {
  it('formats elapsed times from seconds to days', () => {
    assert.equal(formatArchiveAge(NOW - 10_000, NOW), 'just now');
    assert.equal(formatArchiveAge(NOW + 5_000, NOW), 'just now');
    assert.equal(formatArchiveAge(NOW - 5 * MINUTE, NOW), '5m ago');
    assert.equal(formatArchiveAge(NOW - 3 * HOUR, NOW), '3h ago');
    assert.equal(formatArchiveAge(NOW - 1 * DAY, NOW), '1 day ago');
    assert.equal(formatArchiveAge(NOW - 2 * DAY - 5 * HOUR, NOW), '2 days ago');
  });
});

describe('formatArchiveDeletion', () => {
  it('returns null when auto-purge is disabled', () => {
    assert.equal(formatArchiveDeletion(NOW - DAY, 0, NOW), null);
    assert.equal(formatArchiveDeletion(NOW - DAY, -1, NOW), null);
  });

  it('formats remaining retention time until permanent deletion', () => {
    assert.equal(
      formatArchiveDeletion(NOW - 2 * DAY - HOUR, 3, NOW),
      'Permanently deletes in 23h',
    );

    assert.equal(
      formatArchiveDeletion(NOW - 3 * DAY + 30 * MINUTE, 3, NOW),
      'Permanently deletes in <1h',
    );

    assert.equal(
      formatArchiveDeletion(NOW - 3 * DAY - MINUTE, 3, NOW),
      'Scheduled for permanent deletion',
    );

    assert.equal(
      formatArchiveDeletion(NOW - 3 * DAY - MINUTE, 3, NOW, true),
      'Scheduled for permanent deletion, unless its worktree has unsaved work',
    );

    assert.equal(
      formatArchiveDeletion(NOW - 1 * DAY, 3, NOW),
      'Permanently deletes in 2 days',
    );

    assert.equal(
      formatArchiveDeletion(NOW - 2 * DAY, 3, NOW),
      'Permanently deletes in 1 day',
    );
  });
});
