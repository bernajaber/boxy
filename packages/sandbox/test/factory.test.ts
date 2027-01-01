import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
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
import {localeCandidates, parseMoCatalog} from '../src/localized-errno.ts';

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

test('isSandboxDenied detects localized git config lock failures in any language', () => {
  assert.equal(
    isSandboxDenied(
      128,
      null,
      'erro: não foi possível bloquear o arquivo de configuração .git/config\nfatal: o branch foi renomeado, mas a atualização do arquivo de configuração falhou\n',
    ),
    true,
  );

  assert.equal(
    isSandboxDenied(
      128,
      null,
      'erreur : impossible de verrouiller le fichier de configuration /repo/.git/worktrees/wt/config.worktree\n',
    ),
    true,
  );

  assert.equal(
    isSandboxDenied(128, null, '错误：无法锁定配置文件 .git/config\n'),
    true,
  );

  assert.equal(
    isSandboxDenied(
      128,
      null,
      "fatal: argumento ambíguo 'none': revisão desconhecida ou caminho fora da árvore de trabalho.\n",
    ),
    false,
  );
});

test('localized libc .mo catalog lookup detects non-English strerror messages on Linux/POSIX', () => {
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

  assert.deepEqual(
    localeCandidates({LANGUAGE: 'pt_BR:es_ES', LANG: 'pt_BR.UTF-8'}),
    ['pt_BR', 'pt', 'es_ES', 'es'],
  );

  assert.deepEqual(localeCandidates({LC_ALL: 'C', LANGUAGE: 'pt_BR'}), []);

  const localeRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-mo-')));

  try {
    const moDir = path.join(localeRoot, 'pt_BR', 'LC_MESSAGES');
    mkdirSync(moDir, {recursive: true});
    writeFileSync(path.join(moDir, 'libc.mo'), makeMoBuffer(entries));

    const ptEnv = {LANGUAGE: 'pt_BR', LANG: 'pt_BR.UTF-8'};

    assert.equal(
      isSandboxDenied(
        1,
        null,
        'touch: /etc/hosts: Sistema de arquivos somente para leitura',
        ptEnv,
        [localeRoot],
      ),
      true,
    );

    assert.equal(
      isSandboxDenied(1, null, 'sh: 1: operação não permitida', ptEnv, [
        localeRoot,
      ]),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('bash: /etc/hosts: Permissão negada', ptEnv, [
        localeRoot,
      ]),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('curl: (7) A rede está inacessível', ptEnv, [
        localeRoot,
      ]),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('mv: Dispositivo ou recurso ocupado', ptEnv, [
        localeRoot,
      ]),
      true,
    );

    assert.equal(
      isLinuxSandboxDeniedOutput('erro comum de teste', ptEnv, [localeRoot]),
      false,
    );
  } finally {
    rmSync(localeRoot, {recursive: true, force: true});
  }
});
