import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';

import {LocalSandbox} from '../src/index.ts';

const ZSH = '/bin/zsh';
const zsh = {skip: !existsSync(ZSH)};
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'loop-zsh-')));
const bin = path.join(root, "it's a bin");
const before = {...process.env};

mkdirSync(bin);
writeFileSync(path.join(bin, 'mytool'), '#!/bin/sh\necho mine\n', {
  mode: 0o755,
});

writeFileSync(path.join(root, 'a.ts'), 'legacyFetch()\n');

/** Sets what the user's own startup file does with PATH, in every zsh that starts. */
const startup = (PATH: string) =>
  writeFileSync(
    path.join(root, '.zshenv'),
    `export PATH=${PATH} FROM_STARTUP=yes\n`,
  );

process.env.SHELL = ZSH;
process.env.ZDOTDIR = root;
process.env.PATH = `${bin}:/usr/bin:/bin`;

after(() => {
  process.env = before;
  rmSync(root, {recursive: true, force: true});
});

for (const isolation of ['none', 'auto'] as const) {
  const run = async (command: string) => {
    const sandbox = new LocalSandbox({root, isolation});
    const {exitCode, output} = await sandbox.exec(command);

    return {exitCode, output};
  };

  test(
    `a zsh startup file that replaces PATH hides none of the app's programs (isolation ${isolation})`,
    zsh,
    async () => {
      // As nix-darwin's /etc/zshenv does.
      startup('/from-startup');
      assert.deepEqual(await run('mytool'), {exitCode: 0, output: 'mine\n'});
      assert.deepEqual(await run('echo "$PATH $FROM_STARTUP $WERK_APP_PATH"'), {
        exitCode: 0,
        output: `${bin}:/usr/bin:/bin:/from-startup yes \n`,
      });
    },
  );

  test(
    `a zsh startup file that only adds to PATH has the last word (isolation ${isolation})`,
    zsh,
    async () => {
      // The machine's own /etc/zshenv runs first and may replace PATH, so this one starts from the app's.
      startup(`"/first:${process.env.PATH}:/last"`);
      assert.deepEqual(await run('echo "$PATH"'), {
        exitCode: 0,
        output: `/first:${bin}:/usr/bin:/bin:/last\n`,
      });

      // Moves a folder the app has too to the front, and drops its second mention.
      startup(`"/bin:${process.env.PATH}"; typeset -U path; export`);
      assert.deepEqual(await run('echo "$PATH"'), {
        exitCode: 0,
        output: `/bin:${bin}:/usr/bin\n`,
      });
    },
  );

  test(
    `a glob that matches nothing doesn't drop the command in zsh (isolation ${isolation})`,
    zsh,
    async () => {
      startup('"$PATH"');
      assert.deepEqual(
        await run('grep -rl legacyFetch . --include=*.ts | head'),
        {exitCode: 0, output: './a.ts\n'},
      );

      assert.deepEqual(await run('echo *.ts'), {exitCode: 0, output: 'a.ts\n'});
    },
  );
}
