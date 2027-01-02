import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {ListeningPort} from '@n8n-werk/protocol/host-api/ports';

import {describePort} from '../src/renderer/src/features/ports/ports-pure.ts';

const port = (command: string): ListeningPort => ({
  port: 3000,
  pid: 42,
  processName: 'node',
  command,
  ownedByPlace: true,
  bindAddress: '127.0.0.1',
  protocol: 'TCP',
});

test('port descriptions abbreviate Linux and Windows home paths', () => {
  assert.equal(
    describePort(port('node /home/alice/scripts/server.js')).detail,
    '~/scripts/server.js',
  );

  assert.equal(
    describePort(port('/home/alice/bin/server --flag')).detail,
    '~/bin/server --flag',
  );

  assert.equal(
    describePort(port(String.raw`node C:\Users\Alice\scripts\server.js`))
      .detail,
    '~/scripts/server.js',
  );

  assert.equal(
    describePort(port(String.raw`C:\Users\Alice\bin\server.exe --flag`)).detail,
    '~/bin/server.exe --flag',
  );
});
