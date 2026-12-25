import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';

import {
  keymapDir,
  keymapHandlers,
  parseKeymap,
  readKeymap,
} from '../src/handlers/keymap-handlers';

type Deps = Parameters<typeof keymapHandlers>[0];

const parse = (file: unknown, platform = 'darwin') =>
  parseKeymap(JSON.stringify(file), platform);

test('a keymap file gives its keys as changes, what it takes away first', () => {
  assert.deepEqual(
    parse({
      $schema: './keymap.schema.json',
      map: {'Space p': 'palette.open', o: ['sidebar.open', 'mode.insert']},
      unmap: ['H', {keys: 'o', command: 'mode.insert'}],
    }),
    {
      ops: [
        {op: 'unmap', keys: 'H'},
        {op: 'unmap', keys: 'o', command: 'mode.insert'},
        {op: 'map', keys: 'Space p', command: 'palette.open'},
        {op: 'map', keys: 'o', command: 'sidebar.open'},
        {op: 'map', keys: 'o', command: 'mode.insert'},
      ],
    },
  );

  // Keys are read as the window writes them: one space between key names.
  assert.deepEqual(parse({map: {'  Space   t ': ' terminal.toggle '}}).ops, [
    {op: 'map', keys: 'Space t', command: 'terminal.toggle'},
  ]);

  assert.deepEqual(parse({}), {ops: []});
});

test('a keymap file can have comments and trailing commas', () => {
  assert.deepEqual(
    parseKeymap(`{
      // As in Neovim.
      "map": {
        ";": "palette.open", // the : key
        "Space r": "mod:rig-panel/refresh", /* a mod's */
      },
    }`),
    {
      ops: [
        {op: 'map', keys: ';', command: 'palette.open'},
        {op: 'map', keys: 'Space r', command: 'mod:rig-panel/refresh'},
      ],
    },
  );
});

test("a platform's part applies after the rest, and only on that platform", () => {
  const file = {
    map: {']': 'thread.next'},
    platforms: {
      darwin: {map: {'C-n': 'sidebar.toggle'}, unmap: [']']},
      linux: {map: {'C-t': 'terminal.toggle'}},
    },
  };

  assert.deepEqual(parse(file, 'darwin').ops, [
    {op: 'map', keys: ']', command: 'thread.next'},
    {op: 'unmap', keys: ']'},
    {op: 'map', keys: 'C-n', command: 'sidebar.toggle'},
  ]);

  assert.deepEqual(parse(file, 'linux').ops, [
    {op: 'map', keys: ']', command: 'thread.next'},
    {op: 'map', keys: 'C-t', command: 'terminal.toggle'},
  ]);

  assert.deepEqual(parse(file, 'win32').ops, [
    {op: 'map', keys: ']', command: 'thread.next'},
  ]);
});

test('a command the app has no such name for is passed on, for the window to say so', () => {
  assert.deepEqual(parse({map: {x: 'thread.nxt'}}), {
    ops: [{op: 'map', keys: 'x', command: 'thread.nxt'}],
  });
});

test('a file of the wrong shape changes no keys and says where it is wrong', () => {
  const cases: [unknown, RegExp][] = [
    [{map: {']': 'thread.next'}, keys: {}}, /^Unrecognized key: "keys"/],
    [{map: {'Space p': 5}}, /^map\["Space p"\]: Expected a command, or a list/],
    [{map: {x: ['palette.open', 1]}}, /^map\.x\[1\]: .*expected string/],
    [
      {unmap: [{keys: 'o', cmd: 'mode.insert'}]},
      /^unmap\[0\]: Unrecognized key: "cmd"/,
    ],
    [
      {unmap: [{keys: 'o', command: 'mode.insert', also: 1}]},
      /^unmap\[0\]: Unrecognized key: "also"/,
    ],
    [{unmap: [7]}, /^unmap\[0\]: Expected keys, or/],
    [{unmap: ['  ']}, /^unmap\[0\]: Empty/],
    [{map: {'': 'palette.open'}}, /^map\[""\]: Empty/],
    [{map: {['a'.repeat(201)]: 'palette.open'}}, /^map\.a+: Too big/],
    [{platforms: {darwin: {map: {a: 1}}}}, /^platforms\.darwin\.map\.a:/],
    [{platforms: {macos: {}}}, /^platforms: Unrecognized key: "macos"/],
    [[], /expected object/],
    [{map: {a: 1}, unmap: 'H'}, /^map\.a: .*\(and 1 more\)$/],
  ];

  for (const [file, error] of cases) {
    const read = parse(file);
    assert.deepEqual(read.ops, [], JSON.stringify(file));
    assert.match(read.error ?? '', error, JSON.stringify(file));
  }

  // An error's line and column are the file's own, comments and all.
  const syntax = parseKeymap(
    '{\n  /* mine\n     own */ // keys\n  "map": {"a": x}\n}',
  );

  assert.deepEqual(syntax.ops, []);
  assert.match(syntax.error ?? '', /JSON/);
});

test('keymaps over the limits change no keys', () => {
  const long = parse({map: {a: 'x'.repeat(201)}});
  assert.deepEqual(long.ops, []);
  assert.match(long.error ?? '', /^map\.a: Too big/);

  const map = Object.fromEntries(
    Array.from({length: 1001}, (_, i) => [`k${i}`, 'palette.open']),
  );

  assert.deepEqual(parse({map}), {
    ops: [],
    error: 'More than 1000 keys given or taken away',
  });

  assert.equal(
    parse({map: Object.fromEntries(Object.entries(map).slice(1))}).ops.length,
    1000,
  );

  const dir = mkdtempSync(join(tmpdir(), 'keymap-'));
  const path = join(dir, 'keymap.json');
  writeFileSync(path, JSON.stringify({map: {a: 'x'.repeat(70 * 1024)}}));
  assert.deepEqual(readKeymap(path), {
    path,
    ops: [],
    error: 'keymap.json is over 64 KB',
  });
});

test('a keymap.json that is not a file is refused without being read', t => {
  const dir = mkdtempSync(join(tmpdir(), 'keymap-'));
  const path = join(dir, 'keymap.json');
  mkdirSync(path);
  assert.deepEqual(readKeymap(path), {
    path,
    ops: [],
    error: 'keymap.json is not a file',
  });

  if (process.platform === 'win32') return t.skip('no named pipes here');
  // A pipe would hold the host until something writes to it.
  const pipe = join(dir, 'pipe.json');
  execFileSync('mkfifo', [pipe]);
  assert.equal(readKeymap(pipe).error, 'keymap.json is not a file');
});

/** A home folder of the test's own, in place of the user's for as long as the test runs. */
function ownHome(t: {after(fn: () => void): void}): string {
  const home = mkdtempSync(join(tmpdir(), 'keymap-home-'));
  // The name the home is read by first, so one set around the test can't win over it.
  const before = process.env.N8N_WERK_HOME;
  process.env.N8N_WERK_HOME = home;

  t.after(() => {
    if (before === undefined) delete process.env.N8N_WERK_HOME;
    else process.env.N8N_WERK_HOME = before;
  });

  return home;
}

/** Saves a file again until the save is seen: a watch just made can miss the first one on macOS. */
async function saveUntil(seen: Promise<void>, file: string, text: string) {
  for (let tries = 0; tries < 50; tries++) {
    writeFileSync(file, text);
    const told = await Promise.race([seen.then(() => true), sleep(200)]);
    if (told) return;
  }

  assert.fail('The save was never seen.');
}

test('asking for the keys only reads: no file is no keys, and none is made', async t => {
  const home = join(ownHome(t), 'not-yet');
  process.env.N8N_LOOP_CONFIG_HOME = home;
  t.after(() => delete process.env.N8N_LOOP_CONFIG_HOME);

  const handlers = keymapHandlers({
    env: {desktop: {}},
    events: {push: () => {}},
  } as unknown as Deps);

  assert.deepEqual(await handlers.keymap(), {
    path: join(home, 'keymap.json'),
    ops: [],
  });

  assert.equal(existsSync(home), false);
});

test('opening the keymap makes a starter and its schema, never writes over it, and a save is told to the window', async t => {
  const home = ownHome(t);
  const opened: string[] = [];
  const shown: string[] = [];
  let refuses = '';

  let saved = () => {};

  const handlers = keymapHandlers({
    env: {
      desktop: {
        openPath: async (path: string) => (opened.push(path), refuses),
        showItemInFolder: (path: string) => shown.push(path),
      },
    },
    events: {push: (name: string) => name === 'keymapChanged' && saved()},
  } as unknown as Deps);

  const file = join(home, 'keymap.json');
  const schemaFile = join(home, 'keymap.schema.json');

  await handlers.openKeymap();
  assert.deepEqual(opened, [file]);
  assert.deepEqual(shown, []);

  // The starter changes no keys, and names the schema, which names the commands.
  const starter = readFileSync(file, 'utf8');
  assert.deepEqual(parseKeymap(starter), {ops: []});
  assert.match(starter, /"\$schema": "\.\/keymap\.schema\.json"/);
  const schema = readFileSync(schemaFile, 'utf8');
  assert.ok(JSON.parse(schema).properties.map);
  assert.match(schema, /"palette\.open"/);

  // The keymap is the user's from then on; a schema the app didn't write is theirs too.
  writeFileSync(file, '{"map": {"]": "thread.next"}}');
  writeFileSync(schemaFile, '{"mine": true}');
  refuses = 'No application knows how to open it';
  await handlers.openKeymap();
  assert.equal(readFileSync(file, 'utf8'), '{"map": {"]": "thread.next"}}');
  assert.equal(readFileSync(schemaFile, 'utf8'), '{"mine": true}');
  // Nothing opens it: it's shown in its folder instead.
  assert.deepEqual(shown, [file]);

  const change = new Promise<void>(resolve => (saved = resolve));
  await saveUntil(change, file, '{"unmap": ["H"]}');
  assert.deepEqual((await handlers.keymap()).ops, [{op: 'unmap', keys: 'H'}]);

  // Thrown away, it's no keys again, and stays gone until it's opened.
  rmSync(file);
  assert.deepEqual(await handlers.keymap(), {path: file, ops: []});
  assert.equal(existsSync(file), false);
});

test('an old schema of the app is replaced whole, and one linked from elsewhere is left alone', async t => {
  const home = ownHome(t);
  const handlers = keymapHandlers({
    env: {desktop: {openPath: async () => '', showItemInFolder: () => {}}},
    events: {push: () => {}},
  } as unknown as Deps);

  const schemaFile = join(home, 'keymap.schema.json');
  const old =
    '{"$comment": "Written by n8n Loop, and again whenever its commands change. Changes made here are lost."}';

  writeFileSync(schemaFile, old);
  await handlers.openKeymap();
  assert.ok(JSON.parse(readFileSync(schemaFile, 'utf8')).properties.map);
  assert.deepEqual(readdirSync(home).sort(), [
    'keymap.json',
    'keymap.schema.json',
  ]);

  // Written through, a link would change a file outside the folder.
  if (process.platform === 'win32') return t.skip('links need rights here');
  const elsewhere = join(
    mkdtempSync(join(tmpdir(), 'keymap-other-')),
    'x.json',
  );

  writeFileSync(elsewhere, old);
  rmSync(schemaFile);
  symlinkSync(elsewhere, schemaFile);
  await handlers.openKeymap();
  assert.equal(readFileSync(elsewhere, 'utf8'), old);
});

test('a keymap made by hand in a folder that was not there, or was thrown away, is watched once it is read', async t => {
  const home = join(ownHome(t), 'later');
  process.env.N8N_LOOP_CONFIG_HOME = home;
  t.after(() => delete process.env.N8N_LOOP_CONFIG_HOME);

  let saved = () => {};

  const handlers = keymapHandlers({
    env: {desktop: {}},
    events: {push: (name: string) => name === 'keymapChanged' && saved()},
  } as unknown as Deps);

  for (let round = 0; round < 2; round++) {
    assert.deepEqual((await handlers.keymap()).ops, []);
    mkdirSync(home);
    writeFileSync(join(home, 'keymap.json'), '{}');
    assert.deepEqual((await handlers.keymap()).ops, []);

    const change = new Promise<void>(resolve => (saved = resolve));
    await saveUntil(change, join(home, 'keymap.json'), '{"unmap": ["H"]}');
    assert.deepEqual((await handlers.keymap()).ops, [{op: 'unmap', keys: 'H'}]);
    rmSync(home, {recursive: true});
  }
});

test("a host that serves others reads and makes nobody's file", async t => {
  const home = ownHome(t);

  const handlers = keymapHandlers({
    env: {cloudOnly: true},
    events: {push: () => {}},
  } as unknown as Deps);

  assert.deepEqual(await handlers.keymap(), {path: '', ops: []});
  await assert.rejects(async () => handlers.openKeymap());
  assert.equal(existsSync(join(home, 'keymap.json')), false);
});

test('the keymap lives with the config, unless the home was moved', () => {
  const home = join(tmpdir(), 'nobody');

  assert.equal(keymapDir({XDG_CONFIG_HOME: '/x/config'}), '/x/config/boxy');
  assert.match(keymapDir({}), /[/\\]\.config[/\\]boxy$/);

  assert.equal(
    keymapDir({N8N_LOOP_CONFIG_HOME: '/mine', N8N_LOOP_HOME: home}),
    '/mine',
  );

  const before = process.env.N8N_LOOP_HOME;
  process.env.N8N_LOOP_HOME = home;

  try {
    assert.equal(keymapDir({N8N_LOOP_HOME: home}), home);
  } finally {
    if (before === undefined) delete process.env.N8N_LOOP_HOME;
    else process.env.N8N_LOOP_HOME = before;
  }
});

test("a home moved with N8N_WERK_HOME, as werkctl moves it, takes the keymap along and leaves the user's alone", () => {
  const home = join(tmpdir(), 'nobody-werk');
  const before = process.env.N8N_WERK_HOME;
  process.env.N8N_WERK_HOME = home;

  try {
    assert.equal(keymapDir({N8N_WERK_HOME: home}), home);
  } finally {
    if (before === undefined) delete process.env.N8N_WERK_HOME;
    else process.env.N8N_WERK_HOME = before;
  }
});
