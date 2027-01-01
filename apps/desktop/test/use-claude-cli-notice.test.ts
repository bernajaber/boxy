import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  isClaudeCliUpdateVerified,
  parseClaudeCliNoticePreference,
  serializeClaudeCliNoticePreference,
  shouldShowClaudeCliNotice,
  SNOOZE_30_DAYS_MS,
  SNOOZE_7_DAYS_MS,
} from '../src/renderer/src/app/claude-cli-notice-logic.ts';

describe('parseClaudeCliNoticePreference', () => {
  it('returns empty preference for null, empty, or malformed values', () => {
    assert.deepEqual(parseClaudeCliNoticePreference(null), {});
    assert.deepEqual(parseClaudeCliNoticePreference(''), {});
    assert.deepEqual(parseClaudeCliNoticePreference('   '), {});
    assert.deepEqual(parseClaudeCliNoticePreference('{not-json'), {});
    assert.deepEqual(parseClaudeCliNoticePreference('[]'), {});
  });

  it('supports legacy plain version strings', () => {
    assert.deepEqual(parseClaudeCliNoticePreference('2.1.358'), {
      dismissedVersion: '2.1.358',
    });
  });

  it('round-trips structured preferences', () => {
    const snoozeUntil = 1_800_000_000_000;
    const raw = serializeClaudeCliNoticePreference({snoozeUntil});
    assert.deepEqual(parseClaudeCliNoticePreference(raw), {snoozeUntil});

    const neverRaw = serializeClaudeCliNoticePreference({neverShow: true});
    assert.deepEqual(parseClaudeCliNoticePreference(neverRaw), {
      neverShow: true,
    });

    const dismissedRaw = serializeClaudeCliNoticePreference({
      dismissedVersion: '2.1.358',
    });

    assert.deepEqual(parseClaudeCliNoticePreference(dismissedRaw), {
      dismissedVersion: '2.1.358',
    });
  });
});

describe('shouldShowClaudeCliNotice', () => {
  const baseNow = 1_700_000_000_000;

  it('returns true when an update is available and neither dismissed nor offered', () => {
    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.358',
        preference: {},
        offeredVersion: undefined,
        now: baseNow,
      }),
      true,
    );
  });

  it('returns false when CLI is up to date or latestVersion is unknown', () => {
    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: false,
        latestVersion: '2.1.358',
        preference: {},
        offeredVersion: undefined,
        now: baseNow,
      }),
      false,
    );

    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: null,
        preference: {},
        offeredVersion: undefined,
        now: baseNow,
      }),
      false,
    );
  });

  it('stays quiet after dismissing that version, and re-notifies only on a newer version', () => {
    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.358',
        preference: {dismissedVersion: '2.1.358'},
        offeredVersion: undefined,
        now: baseNow,
      }),
      false,
    );

    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.359',
        preference: {dismissedVersion: '2.1.358'},
        offeredVersion: undefined,
        now: baseNow,
      }),
      true,
    );
  });

  it('hides during a 7-day snooze even for newer versions, and reappears once expired', () => {
    const snoozeUntil = baseNow + SNOOZE_7_DAYS_MS;

    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.359',
        preference: {snoozeUntil},
        offeredVersion: undefined,
        now: baseNow + SNOOZE_7_DAYS_MS - 1,
      }),
      false,
    );

    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.358',
        preference: {snoozeUntil},
        offeredVersion: undefined,
        now: snoozeUntil,
      }),
      true,
    );
  });

  it('hides during a 30-day snooze and reappears once expired', () => {
    const snoozeUntil = baseNow + SNOOZE_30_DAYS_MS;

    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.358',
        preference: {snoozeUntil},
        offeredVersion: undefined,
        now: baseNow + SNOOZE_7_DAYS_MS,
      }),
      false,
    );

    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.358',
        preference: {snoozeUntil},
        offeredVersion: undefined,
        now: snoozeUntil + 1000,
      }),
      true,
    );
  });

  it('stays permanently hidden when neverShow is set', () => {
    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '9.9.9',
        preference: {neverShow: true},
        offeredVersion: undefined,
        now: baseNow + SNOOZE_30_DAYS_MS * 10,
      }),
      false,
    );
  });

  it('does not re-trigger in the same session once already offered', () => {
    assert.equal(
      shouldShowClaudeCliNotice({
        updateAvailable: true,
        latestVersion: '2.1.358',
        preference: {},
        offeredVersion: '2.1.358',
        now: baseNow,
      }),
      false,
    );
  });
});

describe('isClaudeCliUpdateVerified', () => {
  it('returns true only when installedVersion reaches or exceeds targetVersion and updateAvailable is false', () => {
    assert.equal(
      isClaudeCliUpdateVerified({
        installedVersion: '2.1.358',
        targetVersion: '2.1.358',
        updateAvailable: false,
      }),
      true,
    );

    assert.equal(
      isClaudeCliUpdateVerified({
        installedVersion: '2.2.0',
        targetVersion: '2.1.358',
        updateAvailable: false,
      }),
      true,
    );
  });

  it('returns false when installedVersion stayed below targetVersion even if registry lookup failed (updateAvailable: false)', () => {
    assert.equal(
      isClaudeCliUpdateVerified({
        installedVersion: '2.1.354',
        targetVersion: '2.1.358',
        updateAvailable: false,
      }),
      false,
    );

    assert.equal(
      isClaudeCliUpdateVerified({
        installedVersion: null,
        targetVersion: '2.1.358',
        updateAvailable: false,
      }),
      false,
    );

    assert.equal(
      isClaudeCliUpdateVerified({
        installedVersion: '2.1.358',
        targetVersion: '2.1.358',
        updateAvailable: true,
      }),
      false,
    );
  });
});
