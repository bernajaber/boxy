import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

import {localSandboxes} from '../src/index.ts';
import {
  isLinuxSandboxDeniedOutput,
  isSandboxDenied,
} from '../src/local-sandbox.ts';
import {
  loadLocalizedDenialCatalog,
  parseMoCatalog,
} from '../src/localized-errno.ts';

test('an unisolated factory gives sandboxes on the requested folders, on any OS', async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-fac-')));
  writeFileSync(path.join(root, 'a.txt'), 'hi');
  const sandbox = localSandboxes('none')({
    mounts: [{name: 'p', path: root}],
    allowNetwork: false,
  });

  assert.equal(sandbox.resolve('a.txt'), path.join(root, 'a.txt'));
  assert.throws(() => sandbox.resolve('../x'), /outside the workspace/);
  assert.match(
    (sandbox as {description?: string}).description ?? '',
    /no OS isolation/,
  );
});

test('per-request isolation: none disables OS isolation even on an auto factory', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-fac-')));
  const sandbox = localSandboxes('auto')({
    mounts: [{name: 'p', path: root}],
    allowNetwork: 'full',
    isolation: 'none',
  });

  assert.equal(sandbox.canEscalate, false);
  assert.match(sandbox.description ?? '', /no OS isolation/);
});

test('bubblewrap factory keeps bubblewrap on auto requests and allows none', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-fac-')));
  const factory = localSandboxes('bubblewrap');

  const isolated = factory({
    mounts: [{name: 'p', path: root}],
    allowNetwork: false,
    isolation: 'auto',
  });

  assert.equal(isolated.canEscalate, true);
  assert.match(isolated.description ?? '', /Bubblewrap/);

  const unisolated = factory({
    mounts: [{name: 'p', path: root}],
    allowNetwork: false,
    isolation: 'none',
  });

  assert.equal(unisolated.canEscalate, false);
  assert.match(unisolated.description ?? '', /no OS isolation/);
});

test('isSandboxDenied detects write denials and nested-sandbox crashes', () => {
  assert.equal(
    isSandboxDenied(1, null, 'EPERM: operation not permitted'),
    true,
  );

  assert.equal(isSandboxDenied(1, null, 'sandbox_init failed'), true);
  assert.equal(isSandboxDenied(1, null, 'Bootstrap look up failed'), true);
  assert.equal(isSandboxDenied(null, 'SIGTRAP', ''), true);
  assert.equal(isSandboxDenied(null, 'SIGABRT', ''), true);
  assert.equal(isSandboxDenied(133, null, ''), true);
  assert.equal(isSandboxDenied(134, null, ''), true);
  assert.equal(isSandboxDenied(0, null, 'operation not permitted'), false);
  assert.equal(isSandboxDenied(1, null, 'ordinary test failure'), false);
});

/** Builds a minimal GNU gettext `.mo` catalog buffer for unit-testing localized libc `strerror` lookup. */
function makeMoBuffer(
  entries: ReadonlyArray<readonly [string, string]>,
  bigEndian = false,
): Buffer {
  const count = entries.length;
  const headerSize = 28;
  const origTableOffset = headerSize;
  const transTableOffset = origTableOffset + count * 8;
  let dataOffset = transTableOffset + count * 8;

  const origBufs = entries.map(([k]) => Buffer.from(k, 'utf8'));
  const transBufs = entries.map(([, v]) => Buffer.from(v, 'utf8'));

  const totalSize =
    dataOffset +
    origBufs.reduce((sum, b) => sum + b.length + 1, 0) +
    transBufs.reduce((sum, b) => sum + b.length + 1, 0);

  const buf = Buffer.alloc(totalSize);
  const writeU32 = (val: number, off: number) =>
    bigEndian ? buf.writeUInt32BE(val, off) : buf.writeUInt32LE(val, off);

  writeU32(0x950412de, 0);
  writeU32(0, 4);
  writeU32(count, 8);
  writeU32(origTableOffset, 12);
  writeU32(transTableOffset, 16);

  for (let i = 0; i < count; i++) {
    const b = origBufs[i]!;
    writeU32(b.length, origTableOffset + i * 8);
    writeU32(dataOffset, origTableOffset + i * 8 + 4);
    b.copy(buf, dataOffset);
    dataOffset += b.length + 1;
  }

  for (let i = 0; i < count; i++) {
    const b = transBufs[i]!;
    writeU32(b.length, transTableOffset + i * 8);
    writeU32(dataOffset, transTableOffset + i * 8 + 4);
    b.copy(buf, dataOffset);
    dataOffset += b.length + 1;
  }

  return buf;
}

test('isSandboxDenied distinguishes localized git config lock failures from malformed or alternate config errors', async () => {
  const localeRoot = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-gitmo-')),
  );

  try {
    const gitCatalogs: ReadonlyArray<
      readonly [string, ReadonlyArray<readonly [string, string]>]
    > = [
      [
        'pt_BR',
        [
          [
            'could not lock config file %s',
            'não foi possível bloquear o arquivo de configuração %s',
          ],
        ],
      ],
      [
        'fr',
        [
          [
            'could not lock config file %s',
            'impossible de verrouiller le fichier de configuration %s',
          ],
        ],
      ],
      ['zh_CN', [['could not lock config file %s', '无法锁定配置文件 %s']]],
    ];

    for (const [locale, entries] of gitCatalogs) {
      const moDir = path.join(localeRoot, locale, 'LC_MESSAGES');
      mkdirSync(moDir, {recursive: true});
      writeFileSync(path.join(moDir, 'git.mo'), makeMoBuffer(entries));
    }

    // Symlinked catalogs must be ignored by bounded regular-file reads.
    const symDir = path.join(localeRoot, 'de', 'LC_MESSAGES');
    mkdirSync(symDir, {recursive: true});
    symlinkSync(
      path.join(localeRoot, 'pt_BR', 'LC_MESSAGES', 'git.mo'),
      path.join(symDir, 'git.mo'),
    );

    const catalog = await loadLocalizedDenialCatalog([localeRoot]);

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'erro: não foi possível bloquear o arquivo de configuração .git/config\nfatal: o branch foi renomeado, mas a atualização do arquivo de configuração falhou\n',
        catalog,
      ),
      true,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'erreur : impossible de verrouiller le fichier de configuration /repo/.git/worktrees/wt/config.worktree\n',
        catalog,
      ),
      true,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        '错误：无法锁定配置文件 .git/config\n',
        catalog,
      ),
      true,
    );

    // Ordinary malformed config errors and generic write/lock errors on alternate config files must NOT trigger sandboxDenied.
    assert.equal(
      isSandboxDenied(
        128,
        null,
        'fatal: bad config line 1 in file .git/config\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'fatal: linha de configuração inválida 1 no arquivo .git/config\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'error: could not write config file /tmp/other.conf\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'error: could not lock config file /tmp/other.conf\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'erro: não foi possível bloquear o arquivo de configuração /tmp/other.conf\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        "fatal: argumento ambíguo 'none': revisão desconhecida ou caminho fora da árvore de trabalho.\n",
        catalog,
      ),
      false,
    );
  } finally {
    rmSync(localeRoot, {recursive: true, force: true});
  }
});

test('localized libc .mo catalog lookup detects non-English strerror messages independently of parent env', async () => {
  const entries = [
    ['Operation not permitted', 'Operação não permitida'],
    ['Read-only file system', 'Sistema de arquivos somente para leitura'],
    ['Permission denied', 'Permissão negada'],
    ['Network is unreachable', 'A rede está inacessível'],
    ['Device or resource busy', 'Dispositivo ou recurso ocupado'],
  ] as const;

  for (const bigEndian of [false, true]) {
    const parsed = parseMoCatalog(
      makeMoBuffer(entries, bigEndian),
      entries.map(([k]) => k),
    );

    assert.equal(
      parsed.get('Operation not permitted'),
      'Operação não permitida',
    );

    assert.equal(
      parsed.get('Read-only file system'),
      'Sistema de arquivos somente para leitura',
    );

    assert.equal(parsed.get('Permission denied'), 'Permissão negada');
  }

  const localeRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-mo-')));

  try {
    const moDir = path.join(localeRoot, 'pt_BR', 'LC_MESSAGES');
    mkdirSync(moDir, {recursive: true});
    writeFileSync(path.join(moDir, 'libc.mo'), makeMoBuffer(entries));

    const catalog = await loadLocalizedDenialCatalog([localeRoot]);

    // Detection must work regardless of the parent app's own locale (e.g. English parent, pt_BR child command).
    assert.equal(
      isSandboxDenied(
        1,
        null,
        'touch: /etc/hosts: Sistema de arquivos somente para leitura',
        catalog,
      ),
      true,
    );

    assert.equal(
      isSandboxDenied(1, null, 'sh: 1: operação não permitida', catalog),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('bash: /etc/hosts: Permissão negada', catalog),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('curl: (7) A rede está inacessível', catalog),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('mv: Dispositivo ou recurso ocupado', catalog),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('erro comum de teste', catalog),
      false,
    );
  } finally {
    rmSync(localeRoot, {recursive: true, force: true});
  }
});
