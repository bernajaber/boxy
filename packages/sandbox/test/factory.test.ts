import assert from 'node:assert/strict';
import {
  chmodSync,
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
  discoverTrustedLocaleDirs,
  EMPTY_LOCALIZED_CATALOG,
  loadLocalizedDenialCatalog,
  loadLocalizedDenialCatalogBounded,
  MAX_LOCALE_ENTRIES_PER_DIR,
  MAX_MO_BYTES,
  parseMoCatalog,
  readBoundedLocales,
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

test('isSandboxDenied distinguishes localized git config lock failures from malformed, alternate, or contended config errors', async () => {
  const localeRoot = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-gitmo-')),
  );

  const externalRoot = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-extmo-')),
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

    // Symlinked catalog pointing to a UNIQUE translation outside localeRoot must be ignored (O_NOFOLLOW).
    const externalMo = path.join(externalRoot, 'unique-symlink.mo');
    writeFileSync(
      externalMo,
      makeMoBuffer([
        [
          'could not lock config file %s',
          'UNIQUE_SYMLINK_ONLY_LOCK_SENTINEL %s',
        ],
      ]),
    );

    const symDir = path.join(localeRoot, 'de', 'LC_MESSAGES');
    mkdirSync(symDir, {recursive: true});
    symlinkSync(externalMo, path.join(symDir, 'git.mo'));

    // Symlinked parent directory pointing outside localeRoot must also be ignored.
    const externalParent = path.join(externalRoot, 'escaped-messages');
    mkdirSync(externalParent, {recursive: true});
    writeFileSync(
      path.join(externalParent, 'git.mo'),
      makeMoBuffer([
        ['could not lock config file %s', 'LINKED_PARENT_DIR_LOCK_SENTINEL %s'],
      ]),
    );

    const linkedParentLocale = path.join(localeRoot, 'it');
    mkdirSync(linkedParentLocale, {recursive: true});
    symlinkSync(externalParent, path.join(linkedParentLocale, 'LC_MESSAGES'));

    // Oversized catalog (> MAX_MO_BYTES) must be rejected and not loaded.
    const bigDir = path.join(localeRoot, 'es', 'LC_MESSAGES');
    mkdirSync(bigDir, {recursive: true});
    const bigBuf = Buffer.concat([
      makeMoBuffer([
        ['could not lock config file %s', 'OVERSIZED_CATALOG_SENTINEL %s'],
      ]),
      Buffer.alloc(MAX_MO_BYTES + 16),
    ]);

    writeFileSync(path.join(bigDir, 'git.mo'), bigBuf);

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

    // Symlink-only file, linked parent directory, and oversized catalogs must NOT be loaded.
    assert.equal(
      isSandboxDenied(
        128,
        null,
        'error: UNIQUE_SYMLINK_ONLY_LOCK_SENTINEL .git/config\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'error: LINKED_PARENT_DIR_LOCK_SENTINEL .git/config\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'error: OVERSIZED_CATALOG_SENTINEL .git/config\n',
        catalog,
      ),
      false,
    );

    // Lock contention with an explicit non-denial reason (English and localized) must NOT trigger sandboxDenied.
    assert.equal(
      isSandboxDenied(
        128,
        null,
        'error: could not lock config file .git/config: File exists\n',
        catalog,
      ),
      false,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'erro: não foi possível bloquear o arquivo de configuração .git/config: Arquivo existe\n',
        catalog,
      ),
      false,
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
    rmSync(externalRoot, {recursive: true, force: true});
  }
});

test('trusted runtime discovery finds configured git prefix and GIT_TEXTDOMAINDIR and honors timeout fallback', async () => {
  const customPrefix = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-custom-git-')),
  );

  const customDomain = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-textdomain-')),
  );

  try {
    // 1. Host PATH git prefix discovery (<prefix>/bin/git -> <prefix>/share/locale).
    const binDir = path.join(customPrefix, 'bin');
    const shareLocale = path.join(
      customPrefix,
      'share',
      'locale',
      'pt_BR',
      'LC_MESSAGES',
    );

    mkdirSync(binDir, {recursive: true});
    mkdirSync(shareLocale, {recursive: true});
    const fakeGit = path.join(binDir, 'git');
    writeFileSync(fakeGit, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeGit, 0o755);
    writeFileSync(
      path.join(shareLocale, 'git.mo'),
      makeMoBuffer([
        ['could not lock config file %s', 'CUSTOM_PREFIX_GIT_LOCK %s'],
      ]),
    );

    // 2. Host GIT_TEXTDOMAINDIR discovery.
    const tdLocale = path.join(customDomain, 'pt_BR', 'LC_MESSAGES');
    mkdirSync(tdLocale, {recursive: true});
    writeFileSync(
      path.join(tdLocale, 'git.mo'),
      makeMoBuffer([
        ['could not lock config file %s', 'CUSTOM_TEXTDOMAIN_GIT_LOCK %s'],
      ]),
    );

    const trustedDirs = await discoverTrustedLocaleDirs({
      PATH: binDir,
      GIT_TEXTDOMAINDIR: customDomain,
    });

    assert.ok(trustedDirs.includes(customDomain));
    assert.ok(trustedDirs.includes(path.join(customPrefix, 'share', 'locale')));

    const discovered = await loadLocalizedDenialCatalog(
      trustedDirs.filter(
        d =>
          d === customDomain ||
          d === path.join(customPrefix, 'share', 'locale'),
      ),
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'erro: CUSTOM_PREFIX_GIT_LOCK .git/config\n',
        discovered,
      ),
      true,
    );

    assert.equal(
      isSandboxDenied(
        128,
        null,
        'erro: CUSTOM_TEXTDOMAIN_GIT_LOCK .git/config\n',
        discovered,
      ),
      true,
    );

    // 3. Bounded timeout fallback returns EMPTY_LOCALIZED_CATALOG without throwing or stalling.
    const slow = await loadLocalizedDenialCatalogBounded(
      15,
      () => new Promise(() => {}),
    );

    assert.deepEqual(slow, EMPTY_LOCALIZED_CATALOG);

    // 4. Shared index coalesces concurrent default loads into a single promise.
    const firstShared = loadLocalizedDenialCatalog();
    const secondShared = loadLocalizedDenialCatalog();
    assert.equal(firstShared, secondShared);
    await firstShared;
  } finally {
    rmSync(customPrefix, {recursive: true, force: true});
    rmSync(customDomain, {recursive: true, force: true});
  }
});

test('catalog directory traversal counts filtered entries toward MAX_LOCALE_ENTRIES_PER_DIR', async () => {
  const crowded = realpathSync(
    mkdtempSync(path.join(tmpdir(), 'loop-crowded-')),
  );

  try {
    // 1. Filtered `en_*` entries count toward the visited budget (10 filtered + 5 non-English with cap 4 => <= 4).
    for (let i = 0; i < 10; i++) {
      mkdirSync(path.join(crowded, `en_${String(i).padStart(4, '0')}`));
    }

    for (let i = 0; i < 5; i++) {
      mkdirSync(path.join(crowded, `fr_${String(i).padStart(4, '0')}`));
    }

    const capped = await readBoundedLocales(crowded, 4);
    assert.ok(capped.length <= 4, `expected <= 4, got ${capped.length}`);

    // 2. More than MAX_LOCALE_ENTRIES_PER_DIR entries never returns more than MAX_LOCALE_ENTRIES_PER_DIR.
    for (let i = 5; i < MAX_LOCALE_ENTRIES_PER_DIR + 10; i++) {
      mkdirSync(path.join(crowded, `fr_${String(i).padStart(4, '0')}`));
    }

    const bounded = await readBoundedLocales(crowded);
    assert.ok(
      bounded.length <= MAX_LOCALE_ENTRIES_PER_DIR,
      `expected <= ${MAX_LOCALE_ENTRIES_PER_DIR}, got ${bounded.length}`,
    );
  } finally {
    rmSync(crowded, {recursive: true, force: true});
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
