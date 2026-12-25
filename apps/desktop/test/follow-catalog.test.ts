import assert from 'node:assert/strict';
import {test} from 'node:test';

import {followCatalog} from '../src/renderer/src/lib/catalog.ts';

test('an open list loads again when a catalog arrives or the computer comes online, until it closes', t => {
  const pushed = new Set<() => void>();
  const win = Object.assign(new EventTarget(), {
    n8nWerk: {
      onCatalogChanged: (listener: () => void) => {
        pushed.add(listener);

        return () => pushed.delete(listener);
      },
    },
  });

  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {value: win, configurable: true});
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  let loads = 0;
  const stop = followCatalog(() => {
    loads++;
  });

  assert.equal(loads, 1);
  for (const listener of pushed) listener();
  assert.equal(loads, 2);
  win.dispatchEvent(new Event('online'));
  assert.equal(loads, 3);

  stop();
  assert.equal(pushed.size, 0);
  win.dispatchEvent(new Event('online'));
  assert.equal(loads, 3);
});
