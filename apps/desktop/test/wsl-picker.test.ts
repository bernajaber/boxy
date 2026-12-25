import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  sortWslDistros,
  wslPickerMode,
  type WslDistroOption,
} from '../src/renderer/src/features/projects/wsl-picker-pure.ts';

const UBUNTU: WslDistroOption = {
  name: 'Ubuntu',
  default: true,
  rootPath: '\\\\wsl.localhost\\Ubuntu\\home',
};

const DEBIAN: WslDistroOption = {
  name: 'Debian',
  default: false,
  rootPath: '\\\\wsl.localhost\\Debian\\home',
};

const ARCH: WslDistroOption = {
  name: 'Arch',
  default: false,
  rootPath: '\\\\wsl.localhost\\Arch\\home',
};

test('sortWslDistros places the default distro first without mutating input', () => {
  const input = [DEBIAN, UBUNTU, ARCH];
  const sorted = sortWslDistros(input);

  assert.deepEqual(
    sorted.map(d => d.name),
    ['Ubuntu', 'Debian', 'Arch'],
  );

  assert.deepEqual(
    input.map(d => d.name),
    ['Debian', 'Ubuntu', 'Arch'],
  );
});

test('wslPickerMode hides WSL controls on macOS/Linux/no-WSL and switches between single and menu on Windows', () => {
  assert.equal(wslPickerMode([]), 'none');
  assert.equal(wslPickerMode([UBUNTU]), 'single');
  assert.equal(wslPickerMode([UBUNTU, DEBIAN]), 'menu');
});
