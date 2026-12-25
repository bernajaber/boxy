import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {detectNodeOsInfo, parseLinuxOsRelease} from '../src/os-info.ts';
import {unlinkProperties} from '../src/scrub.ts';

describe('parseLinuxOsRelease', () => {
  it('parses quoted and unquoted ID and coarse VERSION_ID', () => {
    const ubuntu = parseLinuxOsRelease(`
# Comment line
PRETTY_NAME="Ubuntu 24.04.1 LTS"
NAME="Ubuntu"
VERSION_ID="24.04"
ID=ubuntu
`);

    assert.deepEqual(ubuntu, {os_distro: 'ubuntu', os_version: '24.04'});

    const fedora = parseLinuxOsRelease(`
ID=fedora
VERSION_ID=41
`);

    assert.deepEqual(fedora, {os_distro: 'fedora', os_version: '41'});
  });

  it('truncates patch versions and omits VERSION_ID on rolling distros', () => {
    const alpine = parseLinuxOsRelease('ID=alpine\nVERSION_ID=3.20.3\n');
    assert.deepEqual(alpine, {os_distro: 'alpine', os_version: '3.20'});

    const arch = parseLinuxOsRelease('ID=arch\nBUILD_ID=rolling\n');
    assert.deepEqual(arch, {os_distro: 'arch'});
  });

  it('rejects malformed or overly long distro IDs', () => {
    const bad = parseLinuxOsRelease(
      'ID="Custom Distro / With Spaces"\nVERSION_ID="rolling"\n',
    );

    assert.deepEqual(bad, {});
  });
});

describe('detectNodeOsInfo', () => {
  it('detects macOS coarse version and distribution', () => {
    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'darwin',
        systemVersion: '15.3.1',
        isPackaged: true,
        mas: false,
      }),
      {os_version: '15.3', distribution: 'dmg'},
    );

    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'darwin',
        systemVersion: '26.1.0',
        isPackaged: true,
        mas: true,
      }),
      {os_version: '26.1', distribution: 'mas'},
    );

    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'darwin',
        systemVersion: '15.3.1',
        isPackaged: false,
      }),
      {os_version: '15.3', distribution: 'dev'},
    );
  });

  it('detects Windows 11 vs Windows 10 and distribution', () => {
    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'win32',
        systemVersion: '10.0.22631',
        isPackaged: true,
        windowsStore: false,
      }),
      {os_version: '11', distribution: 'nsis'},
    );

    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'win32',
        release: '10.0.19045',
        isPackaged: true,
        windowsStore: true,
      }),
      {os_version: '10', distribution: 'msix'},
    );
  });

  it('detects Linux distro, version, and packaging format', () => {
    const ubuntuRelease = 'ID=ubuntu\nVERSION_ID="24.04"\n';

    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'linux',
        osReleaseContent: ubuntuRelease,
        env: {APPIMAGE: '/tmp/n8n-Werk.AppImage'},
        isPackaged: true,
      }),
      {os_distro: 'ubuntu', os_version: '24.04', distribution: 'appimage'},
    );

    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'linux',
        osReleaseContent: 'ID=fedora\nVERSION_ID=41\n',
        env: {FLATPAK_ID: 'io.n8n.Werk'},
        isPackaged: true,
      }),
      {os_distro: 'fedora', os_version: '41', distribution: 'flatpak'},
    );

    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'linux',
        osReleaseContent: ubuntuRelease,
        env: {SNAP: '/snap/n8n-werk/1'},
        isPackaged: true,
      }),
      {os_distro: 'ubuntu', os_version: '24.04', distribution: 'snap'},
    );

    assert.deepEqual(
      detectNodeOsInfo({
        platform: 'linux',
        osReleaseContent: 'ID=debian\nVERSION_ID="12"\n',
        env: {},
      }),
      {os_distro: 'debian', os_version: '12'},
    );
  });

  it('omits distribution for non-desktop runtimes when isPackaged is omitted', () => {
    const info = detectNodeOsInfo({
      platform: 'linux',
      osReleaseContent: 'ID=debian\nVERSION_ID="12"\n',
      env: {},
    });

    assert.equal(info.distribution, undefined);
  });
});

describe('unlinkProperties', () => {
  it('strips OS version, distro, distribution, and identifiers from unlinked events', () => {
    const cleaned = unlinkProperties({
      app_version: '0.1.96',
      runtime: 'desktop-renderer',
      platform: 'linux',
      os_version: '24.04',
      os_distro: 'ubuntu',
      distribution: 'appimage',
      install_id: 'host_1234',
      distinct_id: 'acct_5678',
      how: 'no_thanks',
    });

    assert.deepEqual(cleaned, {
      app_version: '0.1.96',
      runtime: 'desktop-renderer',
      platform: 'linux',
      how: 'no_thanks',
    });
  });
});
