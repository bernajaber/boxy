import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ModUiSnapshot, ModView} from '@n8n-werk/protocol/host-api/mods';

import {
  computeModSlotOccupancy,
  MOD_SLOT_ENTRIES,
} from '../src/renderer/src/features/mods/mod-slot-catalog';

const EMPTY_SNAPSHOT: ModUiSnapshot = {
  panels: [],
  railPages: [],
  commands: [],
  threadBadges: [],
  threadMenus: [],
  workspaceMenus: [],
  sourceControlMenus: [],
  statusPills: [],
  composerBanners: [],
};

function makeMod(
  overrides: Partial<ModView> & {id: string; name: string},
): ModView {
  return {
    description: 'Test mod',
    scope: 'user',
    folderPath: '/tmp/mods/' + overrides.id,
    groupId: 'default',
    enabled: true,
    approved: true,
    status: 'active',
    errorCount: 0,
    permissions: [],
    settings: [],
    secrets: [],
    hasHost: true,
    rpcMethods: [],
    tools: [],
    files: [],
    ...overrides,
  };
}

describe('computeModSlotOccupancy', () => {
  it('maps UI contributions and host permissions for active mods', () => {
    const rig = makeMod({
      id: 'rig-control',
      name: 'Rig control',
      permissions: ['workspace.read', 'threads.events'],
      rpcMethods: ['status'],
    });

    const pr = makeMod({
      id: 'pr-watch',
      name: 'PR watch',
      permissions: ['network'],
    });

    const disabled = makeMod({
      id: 'off-mod',
      name: 'Off mod',
      enabled: false,
      status: 'disabled',
      permissions: ['workspace.read'],
    });

    const snapshot: ModUiSnapshot = {
      ...EMPTY_SNAPSHOT,
      panels: [
        {
          id: 'p1',
          modId: 'rig-control',
          modName: 'Rig control',
          title: 'Rig',
          mode: 'view',
        },
        {
          id: 'p2',
          modId: 'pr-watch',
          modName: 'PR watch',
          title: 'PRs',
          mode: 'view',
        },
        {
          id: 'p3',
          modId: 'pr-watch',
          modName: 'PR watch',
          title: 'Checks',
          mode: 'view',
        },
      ],
      statusPills: [
        {
          id: 's1',
          modId: 'pr-watch',
          modName: 'PR watch',
          slot: 'windowbar',
          label: '2 PRs',
        },
        {
          id: 's2',
          modId: 'rig-control',
          modName: 'Rig control',
          slot: 'bots',
          label: 'Rig ok',
        },
      ],
    };

    const occ = computeModSlotOccupancy([rig, pr, disabled], snapshot, false);

    // Deduplicates multiple panels from the same mod into unique active mod count
    assert.equal(occ.counts.get('panel-tab'), 2);
    assert.deepEqual(
      occ.bySlot.get('panel-tab')?.map(m => m.id),
      ['rig-control', 'pr-watch'],
    );

    assert.equal(occ.counts.get('windowbar-pill'), 1);
    assert.equal(occ.counts.get('bots-pill'), 1);
    assert.equal(occ.counts.get('workspace-read'), 1);
    assert.equal(occ.counts.get('thread-hooks'), 1);
    assert.equal(occ.counts.get('rpc-events'), 1);
    assert.equal(occ.counts.get('storage-secrets'), 1);
    // Disabled mod is excluded
    assert.equal(occ.byMod.has('off-mod'), false);
  });

  it('returns empty occupancy when mods are paused', () => {
    const rig = makeMod({
      id: 'rig-control',
      name: 'Rig control',
      permissions: ['workspace.read'],
      rpcMethods: ['status'],
    });

    const occ = computeModSlotOccupancy([rig], EMPTY_SNAPSHOT, true);
    assert.equal(occ.counts.size, 0);
    assert.equal(occ.bySlot.size, 0);
    assert.equal(occ.byMod.size, 0);
  });

  it('keeps all 19 slot ids unique', () => {
    const ids = new Set(MOD_SLOT_ENTRIES.map(s => s.id));
    assert.equal(ids.size, MOD_SLOT_ENTRIES.length);
    assert.equal(MOD_SLOT_ENTRIES.length, 19);
  });
});
