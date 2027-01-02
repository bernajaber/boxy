import assert from 'node:assert/strict';
import {execFile, execFileSync, spawn} from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SKILL = join(ROOT, '.agents/skills/verify-werk');
const run = promisify(execFile);

interface Page {
  evaluate(expression: string): Promise<unknown>;
  send(method: string, params: object): Promise<unknown>;
  close(): void;
}

async function werkctl<T = Record<string, unknown>>(
  ...args: string[]
): Promise<T> {
  const {stdout} = await run(
    process.execPath,
    [join(SKILL, 'werkctl.mjs'), ...args, '--task', 'windows-terminal-link'],
    {cwd: ROOT, maxBuffer: 32 * 1024 * 1024},
  ).catch((err: {stdout?: string; message: string}) => {
    throw new Error(`werkctl ${args.join(' ')}: ${err.stdout || err.message}`);
  });

  return JSON.parse(stdout) as T;
}

async function until(check: () => Promise<unknown>, what: string) {
  const deadline = Date.now() + 20_000;

  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Timed out: ${what}`);
    await wait(200);
  }
}

async function diagnoseDatabase() {
  const {paths, freePort} = (await import(
    pathToFileURL(join(SKILL, 'lib/state.mjs')).href
  )) as {paths: {data: string}; freePort: (start: number) => Promise<number>};

  const databaseDir = join(paths.data, 'embedded-pg');

  if (!existsSync(join(databaseDir, 'PG_VERSION'))) {
    console.error('Database startup diagnostic: no initialized cluster');

    return;
  }

  const require = createRequire(import.meta.url);
  const embeddedRequire = createRequire(require.resolve('embedded-postgres'));
  const {postgres} = (await import(
    pathToFileURL(embeddedRequire.resolve('@embedded-postgres/windows-x64'))
      .href
  )) as {postgres: string};

  const port = await freePort(15432);

  await new Promise<void>(resolve => {
    const child = spawn(
      postgres,
      [
        '-D',
        databaseDir,
        '-p',
        String(port),
        '-c',
        'listen_addresses=127.0.0.1',
      ],
      {windowsHide: true, env: {...process.env, LC_MESSAGES: 'C'}},
    );

    let output = '';

    const collect = (data: Buffer) => {
      output = (output + data.toString()).slice(-16_000);
    };

    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    const timer = setTimeout(() => {
      if (!child.pid) return;

      try {
        execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
          stdio: 'ignore',
          timeout: 5000,
        });
      } catch (error) {
        console.error('Database diagnostic cleanup:', error);
        child.kill();
      }
    }, 10_000);

    child.on('error', error => {
      clearTimeout(timer);
      console.error('Database diagnostic could not launch:', error);
      resolve();
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      console.error(
        `Database diagnostic exit=${code} signal=${signal}:\n${output}`,
      );

      resolve();
    });
  });
}

test(
  'Control-click opens a Windows diagnostic at the requested file line',
  {skip: process.platform !== 'win32', timeout: 240_000},
  async () => {
    const temp = mkdtempSync(join(tmpdir(), 'boxy-link-'));
    const fixture = join(temp, 'fixture');
    const model = join(temp, 'model.json');
    const marker = 'WINDOWS_LINK_TARGET_LINE_42';
    mkdirSync(join(fixture, 'with space'), {recursive: true});
    writeFileSync(
      join(fixture, 'with space', 'target.ts'),
      Array.from({length: 80}, (_, i) =>
        i === 41 ? `// ${marker}` : `// line ${i + 1}`,
      ).join('\n'),
    );

    writeFileSync(model, JSON.stringify({turns: [{say: 'Ready.'}]}));

    let page: Page | undefined;
    let place: {workspaceId: string; worktreeId: string | null} | undefined;

    try {
      await werkctl('launch', '--fresh');
      console.log('Disposable app passed the readiness and isolation checks.');
      const {path} = await werkctl<{path: string}>(
        'seed',
        'project',
        'demo',
        '--files',
        fixture,
      );

      const diagnostic = `${join(path, 'with space', 'target.ts')}:42`;
      await werkctl('model', model);
      const {thread} = await werkctl<{thread: string}>(
        'send',
        'Open a terminal for this project.',
      );

      await werkctl('wait-settle', '--timeout', '30000');
      const {value: state} = await werkctl<{
        value: {
          threads: {
            id: string;
            workspaceId: string;
            worktreeId: string | null;
          }[];
        };
      }>('call', 'getAppState');

      const current = state.threads.find(item => item.id === thread);
      const diagDir = join(ROOT, '.n8n-loop/evidence/windows-terminal-link');
      mkdirSync(diagDir, {recursive: true});
      writeFileSync(
        join(diagDir, 'diag-state.json'),
        JSON.stringify({requestedThread: thread, state}, null, 2),
      );

      assert.ok(current, 'The new thread is present');
      place = {
        workspaceId: current.workspaceId,
        worktreeId: current.worktreeId,
      };

      const helpers = (await import(
        pathToFileURL(join(SKILL, 'lib/instance.mjs')).href
      )) as {page: () => Promise<Page>};

      page = await helpers.page();
      await page.evaluate(`(() => {
        const key = 'rokura:accessibility';
        const settings = JSON.parse(localStorage.getItem(key) || '{}');
        localStorage.setItem(key, JSON.stringify({...settings, screenReader: true}));
        window.dispatchEvent(new StorageEvent('storage', {key}));
      })()`);

      await werkctl('click', 'button', 'Hide sidebar');
      await werkctl('click', 'button', 'Open terminal');
      await werkctl(
        'wait-for',
        'textbox',
        'Terminal input',
        '--timeout',
        '20000',
      );

      const {value: tabs} = await werkctl<{
        value: {
          kind: string;
          owner: string;
          terminalId?: string;
          exited?: boolean;
        }[];
      }>('call', 'getTabs', JSON.stringify([place]));

      const terminal = tabs.find(
        tab => tab.kind === 'terminal' && tab.owner === thread,
      );

      assert.ok(
        terminal?.terminalId && !terminal.exited,
        'The thread has a live terminal',
      );

      const terminalId = terminal.terminalId;
      const readyFile = join(temp, 'shell-ready.txt');
      const safeReadyFile = readyFile.replaceAll("'", "''");
      await werkctl(
        'call',
        'terminalWrite',
        JSON.stringify([
          terminalId,
          `Set-Content -LiteralPath '${safeReadyFile}' -Value 'BOXY_SHELL_READY'\r`,
        ]),
      );

      await until(
        async () => existsSync(readyFile),
        'the shell creates its readiness marker',
      );

      console.log('The Windows shell executed the readiness command.');

      await werkctl(
        'call',
        'terminalWrite',
        JSON.stringify([terminalId, `Write-Output '"${diagnostic}"'\r`]),
      );

      const locate = `(() => {
        const path = ${JSON.stringify(diagnostic)};
        for (const row of document.querySelectorAll('.xterm-accessibility-tree > div')) {
          if ((row.textContent || '').trim() !== '"' + path + '"') continue;
          const at = (row.textContent || '').indexOf(path);
          const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
          let offset = at + 3;
          while (walker.nextNode()) {
            const node = walker.currentNode;
            if (offset < node.textContent.length) {
              const range = document.createRange();
              range.setStart(node, offset);
              range.setEnd(node, offset + 1);
              const r = range.getBoundingClientRect();
              const point = {x: r.x + r.width / 2, y: r.y + r.height / 2};
              return document.elementFromPoint(point.x, point.y)?.closest('.xterm-screen') ? point : null;
            }
            offset -= node.textContent.length;
          }
        }
        return null;
      })()`;

      await until(
        async () => Boolean(await page!.evaluate(locate)),
        'the diagnostic in terminal output',
      );

      console.log('The complete diagnostic appeared in terminal output.');
      assert.ok(
        await page.evaluate(
          `document.querySelectorAll('.xterm-screen canvas').length > 0`,
        ),
        'The terminal uses canvas rendering',
      );

      await werkctl('screenshot', 'before-control-click').catch(error =>
        console.error('Before screenshot unavailable:', error),
      );

      const point = (await page.evaluate(locate)) as {x: number; y: number};
      await page.evaluate(`document.addEventListener('click', event => {
        window.__boxyLinkClick = {trusted: event.isTrusted, control: event.ctrlKey, screen: !!event.target.closest('.xterm-screen')};
      }, {capture: true, once: true})`);

      await page.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        ...point,
      });

      await wait(500);

      for (const type of ['mousePressed', 'mouseReleased']) {
        await page.send('Input.dispatchMouseEvent', {
          type,
          ...point,
          button: 'left',
          buttons: type === 'mousePressed' ? 1 : 0,
          clickCount: 1,
          modifiers: 2,
        });
      }

      assert.deepEqual(
        await page.evaluate('window.__boxyLinkClick'),
        {trusted: true, control: true, screen: true},
        'A trusted Control-click reached the terminal screen',
      );

      console.log('A trusted Control-click reached the terminal screen.');

      await until(
        async () =>
          Boolean(
            await page!.evaluate(`(() => {
              const editor = document.querySelector('.monaco-editor');
              if (!editor) return false;
              const line = Array.from(editor.querySelectorAll('.view-line')).find(e => e.textContent.includes(${JSON.stringify(marker)}));
              if (!line) return false;
              const box = line.getBoundingClientRect();
              const viewport = editor.getBoundingClientRect();
              return box.top >= viewport.top && box.bottom <= viewport.bottom &&
                Array.from(editor.querySelectorAll('.line-numbers')).some(n => n.textContent.trim() === '42' && Math.abs(n.getBoundingClientRect().top - box.top) < 3);
            })()`),
          ),
        'Control-click opens the Windows file at line 42',
      );

      console.log('The file content at line 42 is visible.');

      await werkctl('screenshot', 'after-control-click').catch(error =>
        console.error('After screenshot unavailable:', error),
      );

      await werkctl('snapshot', '--root', 'main');
    } catch (error) {
      if (place) {
        try {
          const {value: tabs} = await werkctl<{
            value: {kind: string; terminalId?: string; exited?: boolean}[];
          }>('call', 'getTabs', JSON.stringify([place]));

          const snapshots = await Promise.all(
            tabs
              .filter(tab => tab.terminalId)
              .map(async tab => ({
                ...tab,
                snapshot: (
                  await werkctl(
                    'call',
                    'terminalSnapshot',
                    JSON.stringify([tab.terminalId]),
                  )
                ).value,
              })),
          );

          const screen =
            page &&
            (await page.evaluate(
              `({rows: Array.from(document.querySelectorAll('.xterm-rows > div'), r => r.textContent), screen: !!document.querySelector('.xterm-screen'), canvases: document.querySelectorAll('.xterm-screen canvas').length})`,
            ));

          console.error(
            'Terminal session diagnostics:',
            JSON.stringify({place, tabs, snapshots, screen}),
          );
        } catch (diagnostic) {
          console.error('Terminal session diagnostics failed:', diagnostic);
        }
      }

      if (String(error).includes('werkctl launch')) {
        await diagnoseDatabase().catch(diagnostic =>
          console.error('Database startup diagnostic failed:', diagnostic),
        );
      }

      await werkctl('screenshot', 'failure').catch(() => {});
      await werkctl('logs', '--tail', '100')
        .then(console.error)
        .catch(() => {});

      throw error;
    } finally {
      page?.close();
      await werkctl('cleanup').catch(err => console.error(err));
      rmSync(temp, {recursive: true, force: true});
    }
  },
);
