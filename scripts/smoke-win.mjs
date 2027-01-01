// Exercise the packaged Windows NSIS installer, embedded Postgres persistence across restarts
// (including spaces in the user-data path), and node-pty integrated terminal.
// Run on a disposable Windows runner, never against a user's profile.
import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

import {createFakeModel} from '../.agents/skills/verify-werk/fake-model/server.mjs';
import {
  appTarget,
  Cdp,
  targets,
} from '../.agents/skills/verify-werk/lib/cdp.mjs';
import {call, seedFake} from '../.agents/skills/verify-werk/lib/seed.mjs';
import {freePort} from '../.agents/skills/verify-werk/lib/state.mjs';
import {checkSignatures, codeFiles} from './win-signatures.mjs';

assert.equal(process.platform, 'win32');
assert.equal(process.argv.length, 3);
const installer = resolve(process.argv[2]);
const root = mkdtempSync(join(tmpdir(), 'werk win smoke '));
const installDir = join(root, 'installed');
const dataDir = join(root, 'user data');
const folder = join(root, 'my project');
mkdirSync(folder, {recursive: true});

// Initialize a real git repository in a path with spaces so worktree and git ops are exercised end-to-end.
execFileSync('git', ['init', '-b', 'main'], {cwd: folder, stdio: 'ignore'});
execFileSync('git', ['config', 'user.email', 'smoke@n8n.io'], {
  cwd: folder,
  stdio: 'ignore',
});

execFileSync('git', ['config', 'user.name', 'Smoke Test'], {
  cwd: folder,
  stdio: 'ignore',
});

writeFileSync(join(folder, 'README.md'), '# Windows smoke repo\n');
execFileSync('git', ['add', 'README.md'], {cwd: folder, stdio: 'ignore'});
execFileSync('git', ['commit', '-m', 'init'], {cwd: folder, stdio: 'ignore'});

const fake = createFakeModel().listen(0, '127.0.0.1');
await once(fake, 'listening');
const port = fake.address().port;

// Silent per-user NSIS install into a temp folder with spaces in the path.
// NSIS requires /D=... to be the final argument and completely unquoted even when the path contains spaces.
execFileSync(
  process.env.ComSpec ?? 'cmd.exe',
  ['/d', '/s', '/c', `""${installer}" /S /D=${installDir}"`],
  {stdio: 'inherit', windowsVerbatimArguments: true},
);

const exe = join(installDir, 'Boxy.exe');
assert.ok(existsSync(exe), `Expected installed executable at ${exe}`);
const uninstaller = join(installDir, 'Uninstall Boxy.exe');

checkSignatures([installer, ...codeFiles(installDir)], {
  signed: process.env.WERK_SIGNED === '1',
  ours: [installer, exe, uninstaller],
});

async function launch(restart) {
  const debug = await freePort(9370);
  const child = spawn(
    exe,
    [
      `--user-data-dir=${dataDir}`,
      `--remote-debugging-port=${debug}`,
      '--disable-gpu',
    ],
    {
      cwd: root,
      stdio: 'inherit',
      env: {
        ...process.env,
        N8N_WERK_SERVER: '1',
        TELEMETRY_DISABLED: '1',
        WERK_TEST: '1',
        WERK_UPDATE_FEED: `http://127.0.0.1:${port}`,
        WERK_UPDATE_FIRST_CHECK_MS: '600000',
      },
    },
  );

  const exited = once(child, 'exit');
  let cdp;

  async function until(label, check) {
    const end = Date.now() + 60_000;

    while (Date.now() < end) {
      assert(
        child.exitCode === null && !child.signalCode,
        `Werk exited during ${label}`,
      );

      const result = await check();
      if (result) return result;
      await delay(250);
    }

    throw new Error(`Timed out waiting for ${label}`);
  }

  try {
    const page = await until('renderer', async () =>
      appTarget(await targets(debug)),
    );

    cdp = await Cdp.connect(page.webSocketDebuggerUrl);
    await until('preload', () => cdp.evaluate('!!window.n8nWerk'));
    const workspace = await call(cdp, 'getAppState');

    if (restart) {
      const proj = workspace.workspaces.find(p => p.name === 'Smoke');
      assert(proj, 'Expected Smoke project after restart');
      assert(
        proj.worktrees.some(
          w =>
            w.name === 'feat/win-smoke' ||
            w.repos?.some(r => r.branch === 'feat/win-smoke'),
        ),
        `Expected feat/win-smoke worktree to persist across restart: ${JSON.stringify(proj.worktrees)}`,
      );

      console.log(
        'Project and git worktree persisted across Windows NSIS restart',
      );

      return;
    }

    console.log('Renderer and local server ready on Windows');
    await seedFake(cdp, port);
    await call(cdp, 'createWorkspace', [
      {name: 'Smoke', sources: [{kind: 'folder', path: folder}]},
    ]);

    const {id: workspaceId} = (await call(cdp, 'getAppState')).workspaces.find(
      p => p.name === 'Smoke',
    );

    const place = {workspaceId, worktreeId: null};
    const tab = await call(cdp, 'openTerminalTab', [
      place,
      `new:${workspaceId}`,
    ]);

    await call(cdp, 'terminalResize', [tab.terminalId, 100, 30]);
    await call(cdp, 'terminalWrite', [
      tab.terminalId,
      'Set-Content -Path terminal-proof -Value pty-ok\r',
    ]);

    const proof = join(folder, 'terminal-proof');
    await until('terminal proof', () => existsSync(proof));
    assert.match(readFileSync(proof, 'utf8'), /pty-ok/);
    console.log('Windows node-pty terminal verified');

    // Exercise a real git worktree creation on Windows (core.longpaths + path handling).
    const wtResult = await call(cdp, 'createWorktree', [
      workspaceId,
      {branch: 'feat/win-smoke'},
    ]);

    assert(
      wtResult.worktreeId,
      `Expected worktreeId from createWorktree: ${JSON.stringify(wtResult)}`,
    );

    const afterWt = await call(cdp, 'getAppState');
    const createdWt = afterWt.workspaces
      .find(p => p.id === workspaceId)
      ?.worktrees.find(w => w.id === wtResult.worktreeId);

    assert(createdWt, 'Expected feat/win-smoke worktree to be created');
    assert(
      existsSync(createdWt.repos[0].path),
      `Expected worktree directory on disk at ${createdWt.repos[0].path}`,
    );

    console.log('Windows git worktree creation verified');

    // Exercise a real agent turn writing a file in the Windows workspace.
    const scriptRes = await fetch(`http://127.0.0.1:${port}/__fake/script`, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        script: {
          turns: [
            {
              expect: 'create windows agent proof',
              say: 'Writing agent proof file.',
              tools: [
                {
                  name: 'run_script',
                  args: {
                    title: 'Write Windows proof and run shell command',
                    code: "const r = await sh('echo win-shell-ok'); await fs.write('agent-proof.txt', 'agent-win-ok:' + r.output.trim() + '\\n'); return r.output;",
                  },
                },
              ],
            },
            {say: 'Done.'},
          ],
        },
      }),
    });

    assert.equal(
      scriptRes.status,
      200,
      'Expected fake model script load to succeed',
    );

    await call(cdp, 'startThread', [
      {
        workspaceId,
        text: 'create windows agent proof',
        attachments: [],
        policy: 'yolo',
        autoTitle: false,
        observeOnFinish: false,
      },
    ]);

    const agentProof = join(folder, 'agent-proof.txt');
    await until('agent proof file', () => existsSync(agentProof));
    assert.match(readFileSync(agentProof, 'utf8'), /agent-win-ok:win-shell-ok/);
    console.log('Windows agent turn and file tool execution verified');
  } catch (err) {
    // Dump server/host logs under dataDir so CI shows the root cause.
    for (const dir of [dataDir, join(dataDir, 'logs'), join(dataDir, 'pg')]) {
      if (!existsSync(dir)) continue;

      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.log')) continue;
        const content = readFileSync(join(dir, name), 'utf8').slice(-4000);
        console.error(`--- ${name} ---\n${content}\n--- end ${name} ---`);
      }
    }

    throw err;
  } finally {
    cdp?.close();

    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
      });
    } catch {}

    await Promise.race([exited, delay(5_000)]);
  }
}

try {
  await launch(false);
  await launch(true);
  assert.ok(existsSync(uninstaller), `Expected uninstaller at ${uninstaller}`);
  execFileSync(uninstaller, ['/S'], {stdio: 'inherit'});

  // NSIS copies itself to %TEMP% and exits before the detached helper deletes files (NSIS Appendix D.1).
  const deadline = Date.now() + 30_000;

  while (
    (existsSync(exe) || existsSync(uninstaller)) &&
    Date.now() < deadline
  ) {
    await delay(250);
  }

  assert.equal(existsSync(exe), false, `Expected uninstaller to remove ${exe}`);
  assert.equal(
    existsSync(uninstaller),
    false,
    `Expected uninstaller to remove ${uninstaller}`,
  );
} finally {
  fake.close();

  try {
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 500,
    });
  } catch {
    // NSIS silent uninstaller spawns a detached helper that may still release handles.
  }
}
