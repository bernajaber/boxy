import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  SETTINGS_INDEX,
  searchSettings,
  tabMatchCounts,
} from '../src/renderer/src/features/settings/settings-search-index';
import {
  SETTINGS_TAB_RULES,
  shownSettingsTabs,
} from '../src/renderer/src/features/settings/shown-tabs';

describe('settings search', () => {
  it('every index entry points to a valid settings tab and has a unique id', () => {
    const validTabs = new Set(SETTINGS_TAB_RULES.map(t => t.id));
    const seen = new Set<string>();

    for (const entry of SETTINGS_INDEX) {
      assert.ok(
        validTabs.has(entry.tab),
        `Unknown tab ${entry.tab} on ${entry.id}`,
      );

      assert.ok(!seen.has(entry.id), `Duplicate entry id: ${entry.id}`);
      seen.add(entry.id);
    }
  });

  it('finds settings by everyday synonyms and labels the matched synonym', () => {
    const yolo = searchSettings('yolo');
    assert.ok(yolo.length > 0);
    assert.equal(yolo[0]!.entry.id, 'agent-policy');
    assert.equal(yolo[0]!.entry.title, 'Approval policy');

    const mute = searchSettings('mute');
    assert.equal(mute[0]!.entry.id, 'editor-chime');
    assert.equal(mute[0]!.matchedSynonym, 'mute');

    const caffeine = searchSettings('caffeine');
    assert.equal(caffeine[0]!.entry.id, 'agent-awake');
    assert.equal(caffeine[0]!.entry.tab, 'agent');
    assert.equal(caffeine[0]!.matchedSynonym, 'caffeine');

    const termTheme = searchSettings('terminal theme');
    assert.equal(termTheme[0]!.entry.id, 'term-theme');
    assert.equal(termTheme[0]!.entry.title, 'Terminal theme');
  });

  it('tolerates minor typos in longer queries', () => {
    const typo = searchSettings('sanbox');
    assert.ok(
      typo.some(r => r.entry.id === 'agent-sandbox'),
      'Expected "sanbox" to match Sandbox commands',
    );
  });

  it('matches multi-word queries across title, section, and keywords', () => {
    const res = searchSettings('terminal font');
    assert.ok(res.length >= 2);
    assert.ok(res.every(r => r.entry.tab === 'terminal'));
  });

  it('respects production tab visibility for desktop, web, mods, and cloud sign-in/flag rules', () => {
    const webAllOff = new Set(
      shownSettingsTabs(SETTINGS_TAB_RULES, () => false, {
        isLocal: false,
        signedIn: false,
      }).map(t => t.id),
    );

    assert.ok(!webAllOff.has('updates'));
    assert.ok(!webAllOff.has('advanced'));
    assert.ok(!webAllOff.has('mods'));
    assert.ok(!webAllOff.has('cloud'));

    assert.ok(
      searchSettings('update', {
        allowedTabs: webAllOff,
        isDesktop: false,
      }).every(r => r.entry.tab !== 'updates'),
    );

    assert.ok(
      searchSettings('reset', {
        allowedTabs: webAllOff,
        isDesktop: false,
      }).every(r => r.entry.tab !== 'advanced'),
    );

    assert.ok(
      searchSettings('mods', {allowedTabs: webAllOff, isDesktop: false}).every(
        r => r.entry.tab !== 'mods',
      ),
    );

    assert.ok(
      searchSettings('Account & Cloud sync', {
        allowedTabs: webAllOff,
        isDesktop: false,
        signedIn: false,
      }).every(r => r.entry.tab !== 'cloud'),
    );

    // Cloud tab appears when signed in even with cloud flag off, and when cloud flag is on
    const desktopSignedIn = new Set(
      shownSettingsTabs(SETTINGS_TAB_RULES, () => false, {
        isLocal: true,
        signedIn: true,
      }).map(t => t.id),
    );

    assert.ok(desktopSignedIn.has('cloud'));
    assert.ok(desktopSignedIn.has('updates'));
    assert.ok(desktopSignedIn.has('advanced'));
    assert.ok(!desktopSignedIn.has('mods'));
    assert.ok(
      searchSettings('Account & Cloud sync', {
        allowedTabs: desktopSignedIn,
        isDesktop: true,
        signedIn: true,
      }).some(r => r.entry.id === 'cloud-account'),
    );

    const webCloudFlagOn = new Set(
      shownSettingsTabs(SETTINGS_TAB_RULES, id => id === 'cloud', {
        isLocal: false,
        signedIn: false,
      }).map(t => t.id),
    );

    assert.ok(webCloudFlagOn.has('cloud'));
    assert.ok(
      searchSettings('Account & Cloud sync', {
        allowedTabs: webCloudFlagOn,
        isDesktop: false,
        signedIn: false,
      }).some(r => r.entry.id === 'cloud-account'),
    );

    const webModsOn = new Set(
      shownSettingsTabs(SETTINGS_TAB_RULES, id => id === 'mods', {
        isLocal: false,
        signedIn: false,
      }).map(t => t.id),
    );

    assert.ok(webModsOn.has('mods'));
    assert.ok(!webModsOn.has('advanced'));
    assert.ok(
      searchSettings('mods', {allowedTabs: webModsOn, isDesktop: false}).some(
        r => r.entry.tab === 'mods',
      ),
    );

    // Boxy CLI is indexed under its actual title, and removed Privacy switch is absent
    const cli = searchSettings('Boxy CLI', {isDesktop: true});
    assert.equal(cli[0]?.entry.id, 'term-cli');
    assert.equal(cli[0]?.entry.title, 'Boxy CLI');

    assert.ok(
      searchSettings('telemetry').every(r => r.entry.id !== 'editor-telemetry'),
    );
  });

  it('filters per-entry platform, desktop-only, and signed-in availability', () => {
    // Full Disk Access is macOS desktop only
    const fdaMac = searchSettings('Full Disk Access', {
      isDesktop: true,
      platform: 'darwin',
    });

    assert.ok(fdaMac.some(r => r.entry.id === 'agent-fda'));

    const fdaWin = searchSettings('Full Disk Access', {
      isDesktop: true,
      platform: 'win32',
    });

    assert.ok(fdaWin.every(r => r.entry.id !== 'agent-fda'));

    const fdaLinux = searchSettings('Full Disk Access', {
      isDesktop: true,
      platform: 'linux',
    });

    assert.ok(fdaLinux.every(r => r.entry.id !== 'agent-fda'));

    // Desktop-only rows stay hidden on web
    const linksWeb = searchSettings('Open web links', {isDesktop: false});
    assert.ok(linksWeb.every(r => r.entry.id !== 'editor-links'));

    const shellWeb = searchSettings('Startup command', {isDesktop: false});
    assert.ok(shellWeb.every(r => r.entry.id !== 'term-startup'));

    // Cloud machine size & GitHub token target their actual sections and require sign-in
    const machineSignedOut = searchSettings('machine size', {
      isDesktop: true,
      signedIn: false,
    });

    assert.ok(machineSignedOut.every(r => r.entry.id !== 'cloud-machine-size'));

    const machineSignedIn = searchSettings('machine size', {
      isDesktop: true,
      signedIn: true,
    });

    assert.equal(machineSignedIn[0]?.entry.id, 'cloud-machine-size');
    assert.equal(machineSignedIn[0]?.entry.section, 'Cloud sandboxes');

    const ghTokenSignedIn = searchSettings('github token', {
      isDesktop: true,
      signedIn: true,
    });

    assert.equal(ghTokenSignedIn[0]?.entry.id, 'cloud-github-token');
    assert.equal(ghTokenSignedIn[0]?.entry.section, 'Git');
  });

  it('computes per-tab match counts accurately and avoids prose false positives', () => {
    const results = searchSettings('theme');
    assert.ok(
      results.every(r => r.entry.id !== 'term-ligatures'),
      'Expected "theme" not to fuzzy-match "them" in Font ligatures description',
    );

    const counts = tabMatchCounts(results);
    assert.ok((counts.get('editor') ?? 0) >= 2);
    assert.ok((counts.get('terminal') ?? 0) >= 2);
    const total = [...counts.values()].reduce((a, b) => a + b, 0);
    assert.equal(total, results.length);
  });

  it('returns an empty array for blank or gibberish queries', () => {
    assert.deepEqual(searchSettings(''), []);
    assert.deepEqual(searchSettings('   '), []);
    assert.deepEqual(searchSettings('zzzznotasetting'), []);
  });
});
