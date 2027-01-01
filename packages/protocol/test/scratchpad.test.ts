import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  invokeCapability,
  pushCapability,
} from '../src/host-api/capabilities.ts';
import {invokeChannels, pushChannels} from '../src/host-api/ipc-channels.ts';
import {invokes} from '../src/host-api/ipc.ts';
import {
  DEFAULT_SCRATCHPAD_LIST_KEYS_LIMIT,
  DEFAULT_SCRATCHPAD_READ_LIMIT,
  defaultPadKind,
  defaultPadTitle,
  parseScratchpadDeepLink,
  scratchpadDeepLink,
  MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS,
  MAX_SCRATCHPAD_ENTRY_DATA_CHARS,
  MAX_SCRATCHPAD_READ_LIMIT,
  MAX_SCRATCHPAD_READ_OUTPUT_CHARS,
  MAX_SCRATCHPAD_TTL_MS,
  ScratchpadAppendEntryInput,
  ScratchpadPadId,
  ScratchpadReadQuery,
  ScratchpadTtlMs,
  ScratchpadUpsertEntryInput,
  ScratchpadUpsertPadInput,
  WELL_KNOWN_PADS,
} from '../src/index.ts';

test('ScratchpadPadId accepts valid slugs and rejects invalid ones', () => {
  assert.equal(ScratchpadPadId.parse('status-ledger'), 'status-ledger');
  assert.equal(ScratchpadPadId.parse('trace-audit'), 'trace-audit');
  assert.equal(ScratchpadPadId.parse('q4_release.notes'), 'q4_release.notes');
  assert.throws(() => ScratchpadPadId.parse(''));
  assert.throws(() => ScratchpadPadId.parse('Status-Ledger'));
  assert.throws(() => ScratchpadPadId.parse('-bad-start'));
  assert.throws(() => ScratchpadPadId.parse('has spaces'));
});

test('well-known pads have expected defaults', () => {
  assert.equal(defaultPadKind('status-ledger'), 'status-ledger');
  assert.equal(defaultPadKind('trace-audit'), 'trace-audit');
  assert.equal(defaultPadKind('custom-notes'), 'general');
  assert.equal(
    defaultPadTitle('status-ledger'),
    WELL_KNOWN_PADS['status-ledger']!.title,
  );

  assert.equal(
    defaultPadTitle('trace-audit'),
    WELL_KNOWN_PADS['trace-audit']!.title,
  );

  assert.equal(defaultPadTitle('release-notes'), 'Release Notes');
});

test('scratchpad IPC channels are registered and portable', () => {
  const names = [
    'listScratchpadPads',
    'getScratchpadPad',
    'upsertScratchpadPad',
    'deleteScratchpadPad',
    'readScratchpadEntries',
    'upsertScratchpadEntry',
    'appendScratchpadEntry',
    'deleteScratchpadEntry',
  ] as const;

  for (const name of names) {
    assert.ok(invokeChannels[name], `missing invokeChannel ${name}`);
    assert.ok(invokes[name], `missing invokes def ${name}`);
    assert.equal(invokeCapability(name), 'portable');
  }

  assert.equal(pushChannels.scratchpadChanged, 'scratchpad:changed');
  assert.equal(pushCapability('scratchpadChanged'), 'portable');
});

test('scratchpad input schemas validate expected payloads', () => {
  const upsert = ScratchpadUpsertEntryInput.parse({
    padId: 'status-ledger',
    key: '2026-11-28:eng',
    content: 'Shipped scratchpad.',
    data: {team: 'eng', date: '2026-11-28', shipped: ['PR #1']},
    expectedVersion: 1,
    actor: 'Dev',
  });

  assert.equal(upsert.padId, 'status-ledger');
  assert.equal(upsert.expectedVersion, 1);

  const append = ScratchpadAppendEntryInput.parse({
    padId: 'trace-audit',
    keyPrefix: '2026-11-28',
    content: 'Audit pass clean.',
    data: {issues: 0},
  });

  assert.equal(append.padId, 'trace-audit');

  const query = ScratchpadReadQuery.parse({
    padId: 'status-ledger',
    prefix: '2026-11-28:',
    limit: 20,
  });

  assert.equal(query.limit, 20);
});

test('scratchpad guardrail constants match expected limits', () => {
  assert.equal(MAX_SCRATCHPAD_TTL_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS, 16_000);
  assert.equal(MAX_SCRATCHPAD_ENTRY_DATA_CHARS, 16_000);
  assert.equal(DEFAULT_SCRATCHPAD_READ_LIMIT, 20);
  assert.equal(MAX_SCRATCHPAD_READ_LIMIT, 100);
  assert.equal(DEFAULT_SCRATCHPAD_LIST_KEYS_LIMIT, 50);
  assert.equal(MAX_SCRATCHPAD_READ_OUTPUT_CHARS, 16_000);
});

test('ScratchpadTtlMs enforces strictly positive TTL up to 7 days max', () => {
  assert.equal(ScratchpadTtlMs.parse(60_000), 60_000);
  assert.equal(
    ScratchpadTtlMs.parse(MAX_SCRATCHPAD_TTL_MS),
    MAX_SCRATCHPAD_TTL_MS,
  );

  assert.throws(() => ScratchpadTtlMs.parse(0));
  assert.throws(() => ScratchpadTtlMs.parse(-1000));
  assert.throws(() => ScratchpadTtlMs.parse(MAX_SCRATCHPAD_TTL_MS + 1));

  // Pad creation accepts valid TTL and rejects > 7d or <= 0
  const pad = ScratchpadUpsertPadInput.parse({
    id: 'short-lived',
    ttlMs: 3600_000,
  });

  assert.equal(pad.ttlMs, 3600_000);
  assert.throws(() =>
    ScratchpadUpsertPadInput.parse({
      id: 'too-long',
      ttlMs: MAX_SCRATCHPAD_TTL_MS + 1,
    }),
  );

  assert.throws(() =>
    ScratchpadUpsertPadInput.parse({
      id: 'zero-ttl',
      ttlMs: 0,
    }),
  );
});

test('scratchpad entry schemas enforce 16 KB content and JSON data limits', () => {
  assert.throws(
    () =>
      ScratchpadUpsertEntryInput.parse({
        padId: 'logs',
        key: 'a',
        content: 'a\0b',
      }),
    /NUL/,
  );

  const maxContent = 'x'.repeat(MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS);
  assert.equal(
    ScratchpadUpsertEntryInput.parse({
      padId: 'status-ledger',
      key: 'k1',
      content: maxContent,
    }).content?.length,
    MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS,
  );

  assert.throws(
    () =>
      ScratchpadUpsertEntryInput.parse({
        padId: 'status-ledger',
        key: 'k1',
        content: 'x'.repeat(MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS + 1),
      }),
    /16,000/,
  );

  assert.throws(
    () =>
      ScratchpadAppendEntryInput.parse({
        padId: 'trace-audit',
        content: 'x'.repeat(MAX_SCRATCHPAD_ENTRY_CONTENT_CHARS + 1),
      }),
    /16,000/,
  );

  assert.throws(
    () =>
      ScratchpadUpsertEntryInput.parse({
        padId: 'status-ledger',
        key: 'k2',
        data: {blob: 'a'.repeat(MAX_SCRATCHPAD_ENTRY_DATA_CHARS)},
      }),
    /16,000/,
  );

  assert.throws(
    () =>
      ScratchpadAppendEntryInput.parse({
        padId: 'trace-audit',
        data: {blob: 'a'.repeat(MAX_SCRATCHPAD_ENTRY_DATA_CHARS)},
      }),
    /16,000/,
  );
});

test('ScratchpadReadQuery caps limit at 100', () => {
  assert.equal(
    ScratchpadReadQuery.parse({padId: 'status-ledger', limit: 100}).limit,
    100,
  );

  assert.throws(() =>
    ScratchpadReadQuery.parse({padId: 'status-ledger', limit: 101}),
  );
});

test('scratchpadDeepLink builds encoded werk://scratchpad URLs', () => {
  assert.equal(
    scratchpadDeepLink('status-ledger'),
    'werk://scratchpad/status-ledger',
  );

  assert.equal(
    scratchpadDeepLink('status-ledger', '2026-12-28:release-readiness'),
    'werk://scratchpad/status-ledger/2026-12-28%3Arelease-readiness',
  );

  assert.equal(
    scratchpadDeepLink('release-notes', 'v0.1.97 / highlights'),
    'werk://scratchpad/release-notes/v0.1.97%20%2F%20highlights',
  );

  assert.equal(
    scratchpadDeepLink('status-ledger', '.'),
    'werk://scratchpad/status-ledger?key=.',
  );

  assert.equal(
    scratchpadDeepLink('status-ledger', '..'),
    'werk://scratchpad/status-ledger?key=..',
  );

  // Lone UTF-16 surrogates, control chars, or invalid pad ids return null instead of throwing.
  assert.equal(scratchpadDeepLink('status-ledger', '\ud800'), null);
  assert.equal(scratchpadDeepLink('status-ledger', 'bad\nkey'), null);
  assert.equal(scratchpadDeepLink('Invalid_Pad', 'k1'), null);
});

test('parseScratchpadDeepLink parses valid boxy://, werk://, and loop:// scratchpad links', () => {
  assert.deepEqual(parseScratchpadDeepLink('boxy://scratchpad/status-ledger'), {
    padId: 'status-ledger',
  });

  assert.deepEqual(
    parseScratchpadDeepLink(
      'boxy://scratchpad/status-ledger/2026-12-28%3Arelease-readiness',
    ),
    {padId: 'status-ledger', key: '2026-12-28:release-readiness'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink(
      'BOXY://scratchpad/release-notes?key=v0.1.97%20%2F%20highlights',
    ),
    {padId: 'release-notes', key: 'v0.1.97 / highlights'},
  );

  assert.deepEqual(parseScratchpadDeepLink('werk://scratchpad/status-ledger'), {
    padId: 'status-ledger',
  });

  assert.deepEqual(
    parseScratchpadDeepLink('werk://scratchpad/status-ledger/'),
    {padId: 'status-ledger'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink(
      'werk://scratchpad/status-ledger/2026-12-28%3Arelease-readiness',
    ),
    {padId: 'status-ledger', key: '2026-12-28:release-readiness'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink(
      'loop://scratchpad/trace-audit/2026-12-28:webhook-502',
    ),
    {padId: 'trace-audit', key: '2026-12-28:webhook-502'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink(
      'WERK://scratchpad/release-notes/v0.1.97%20%2F%20highlights',
    ),
    {padId: 'release-notes', key: 'v0.1.97 / highlights'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink('werk://scratchpad/release-notes/a/b'),
    {padId: 'release-notes', key: 'a/b'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink('werk://scratchpad/status-ledger?key=.'),
    {padId: 'status-ledger', key: '.'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink('werk://scratchpad/status-ledger?key=..'),
    {padId: 'status-ledger', key: '..'},
  );

  assert.deepEqual(
    parseScratchpadDeepLink(
      'werk://scratchpad/status-ledger?key=2026-12-28%3Astatus',
    ),
    {padId: 'status-ledger', key: '2026-12-28:status'},
  );
});

test('parseScratchpadDeepLink rejects invalid, malformed, or unrelated links', () => {
  for (const bad of [
    undefined,
    '',
    'https://scratchpad/status-ledger/k1',
    'boxy://thread/abc-123',
    'boxy://scratchpad/',
    'boxy://scratchpad/foo/../status-ledger',
    'boxy://scratchpad/../status-ledger',
    'boxy://scratchpad/status-ledger/..',
    'boxy://scratchpad/status-ledger/%2e%2e',
    'boxy://scratchpad/%2e%2e/status-ledger',
    'boxy://scratchpad/status-ledger?key=%E0%A4%A',
    'werk://scratchpad/foo/../status-ledger',
    'werk://scratchpad/status-ledger/%2e',
    'werk://scratchpad/status-ledger?key=%E0%A4%A',
    'loop://scratchpad/status-ledger/%2e%2e',
    'werk://thread/abc-123',
    'werk://scratchpad/',
    'werk://scratchpad/Invalid_Pad',
    'werk://scratchpad/-bad-start/k1',
    'werk://scratchpad/status-ledger/%E0%A4%A',
    'werk://scratchpad/status-ledger/%20%20',
    'werk://scratchpad/status-ledger/bad%00key',
    'werk://scratchpad/status-ledger/bad%0akey',
    `werk://scratchpad/status-ledger/${'a'.repeat(201)}`,
  ]) {
    assert.equal(
      parseScratchpadDeepLink(bad),
      null,
      `expected null for: ${String(bad)}`,
    );
  }
});
