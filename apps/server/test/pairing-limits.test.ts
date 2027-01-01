import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

import {DeviceStore} from '../src/devices';

test('pairing failures temporarily lock the store and expire', () => {
  const dir = mkdtempSync(join(tmpdir(), 'boxy-pair-limit-'));
  let now = 1_000;

  try {
    const devices = new DeviceStore(dir, () => now);
    const {code} = devices.newPairingCode();
    for (let i = 0; i < 5; i++)
      assert.equal(devices.pair('invalid', 'Test'), undefined);
    assert.equal(devices.pair(code, 'Test'), undefined);
    now += 10 * 60 * 1000 + 1;
    const next = devices.newPairingCode();
    assert.ok(devices.pair(next.code, 'Test'));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('sign-out revokes only the authenticated device', async () => {
  const {deviceGate} = await import('../src/device-gate');
  const dir = mkdtempSync(join(tmpdir(), 'boxy-signout-'));

  try {
    const devices = new DeviceStore(dir);
    const first = devices.pair(devices.newPairingCode().code, 'First')!;
    const second = devices.pair(devices.newPairingCode().code, 'Second')!;
    const gate = deviceGate(devices, {} as never);
    const req = {
      method: 'POST',
      headers: {authorization: `Bearer ${first.token}`},
      socket: {encrypted: false},
    } as never;

    const res = {setHeader() {}, writeHead() {}, end() {}} as never;
    assert.equal(await gate.routes(req, res, '/api/sign-out'), true);
    assert.equal(devices.authenticate(first.token), undefined);
    assert.ok(devices.authenticate(second.token));
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('pairing rejects simple cross-site requests before recording failures', async () => {
  const {deviceGate} = await import('../src/device-gate');
  let attempted = 0;
  const gate = deviceGate(
    {
      pair() {
        attempted++;
      },
    } as never,
    {} as never,
  );

  const req = {
    method: 'POST',
    headers: {'content-type': 'text/plain'},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('{}');
    },
  } as never;

  await assert.rejects(gate.routes(req, {} as never, '/api/pair'), {
    status: 403,
    message: 'Cross-site request blocked.',
  });

  assert.equal(attempted, 0);
});
