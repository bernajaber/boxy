import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';

import type {App} from 'electron';

import {
  registerScratchpadLinks,
  takePendingScratchpadLink,
} from '../src/main/scratchpad-link.ts';

const app = () => new EventEmitter() as App;

test('registerScratchpadLinks handles cold-start argv, macOS open-url, and warm second-instance', t => {
  const electron = app();
  const onOpen = t.mock.fn();

  registerScratchpadLinks(
    electron,
    [
      'n8n-werk',
      '--',
      'werk://scratchpad/status-ledger/2026-12-28%3Arelease-readiness',
    ],
    onOpen,
  );

  assert.deepEqual(takePendingScratchpadLink(), {
    padId: 'status-ledger',
    key: '2026-12-28:release-readiness',
  });

  assert.equal(takePendingScratchpadLink(), null);

  const preventDefault = t.mock.fn();
  electron.emit(
    'open-url',
    {preventDefault},
    'loop://scratchpad/trace-audit/2026-12-28%3Awebhook-502',
  );

  assert.equal(preventDefault.mock.callCount(), 1);
  assert.deepEqual(takePendingScratchpadLink(), {
    padId: 'trace-audit',
    key: '2026-12-28:webhook-502',
  });

  assert.equal(takePendingScratchpadLink(), null);

  electron.emit('second-instance', {}, [
    'n8n-werk',
    'boxy://scratchpad/release-notes/2026-12-29%3Asummary',
    '--flag',
  ]);

  assert.deepEqual(takePendingScratchpadLink(), {
    padId: 'release-notes',
    key: '2026-12-29:summary',
  });

  assert.equal(takePendingScratchpadLink(), null);

  electron.emit('second-instance', {}, [
    'n8n-werk',
    'werk://scratchpad/release-notes',
    '--flag',
  ]);

  assert.deepEqual(takePendingScratchpadLink(), {
    padId: 'release-notes',
  });

  assert.equal(takePendingScratchpadLink(), null);

  // Unrelated or invalid URLs must not trigger onOpen or preventDefault.
  const otherPrevent = t.mock.fn();
  electron.emit('open-url', {preventDefault: otherPrevent}, 'boxy://thread/1');
  electron.emit('open-url', {preventDefault: otherPrevent}, 'werk://thread/1');
  electron.emit(
    'open-url',
    {preventDefault: otherPrevent},
    'werk://scratchpad/Invalid_Pad/k1',
  );

  electron.emit('second-instance', {}, ['n8n-werk', 'werk://scratchpad/']);

  assert.equal(otherPrevent.mock.callCount(), 0);
  assert.equal(takePendingScratchpadLink(), null);
  assert.equal(onOpen.mock.callCount(), 4);
});
