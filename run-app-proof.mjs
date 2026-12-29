// Drives the real app: import a thread into "doomed", delete that workspace mid-import, restart, then import normally.
// Usage: node run-app-proof.mjs <checkout> <before|after> <out folder>
// The checkout is disposable: its file picker is patched to return the synthetic export (a native dialog can't be driven).
import {execFileSync} from 'node:child_process';
import {appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

const [checkout, label, out] = process.argv.slice(2);
mkdirSync(out, {recursive: true});
const logFile = path.join(out, `app-${label}.log`);
writeFileSync(logFile, '');
const t0 = Date.now();
const log = (...a) => {
  const line = `[${label} +${Date.now() - t0}ms] ${a.join(' ')}`;
  console.log(line);
  appendFileSync(logFile, line + '\n');
};
function w(...args) {
  let text;
  try {
    text = execFileSync('node', ['.agents/skills/verify-werk/werkctl.mjs', ...args, '--task', `proof-${label}`], {cwd: checkout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']});
  } catch (e) {
    log('FAILED', args.join(' '), e.stdout, e.stderr);
    throw e;
  }
  log('$ werkctl', args.join(' ').slice(0, 90));
  return JSON.parse(text);
}
const shot = name => copyFileSync(w('screenshot', name).file, path.join(out, `${name}.png`));
const files = dir => (existsSync(dir) ? readdirSync(dir, {recursive: true, withFileTypes: true}).filter(e => e.isFile()).map(e => path.relative(dir, path.join(e.parentPath, e.name))) : []);

const {stateDir} = w('launch', '--fresh');
const state = title => {
  const s = JSON.parse(w('eval', 'window.n8nWerk.getAppState().then(s=>JSON.stringify({workspaces:s.workspaces.map(p=>p.name),threads:s.threads.map(t=>({title:t.title,workspace:(s.workspaces.find(p=>p.id===t.workspaceId)||{name:"(deleted)"}).name}))}))').value);
  const disk = {
    conversationFiles: files(path.join(stateDir, 'data/threads')).length,
    pagesInDoomed: files(path.join(stateDir, 'repos/doomed/.boxy/pages')).filter(f => f !== '.gitignore').length,
    sharedPageFiles: files(path.join(stateDir, 'data/preview-assets')).length,
  };
  log(`STATE ${title}:`, JSON.stringify({...s, ...disk}));
  return {...s, ...disk};
};
function openImport(workspace) {
  w('press', 'Meta+K');
  w('click', 'option', '/^Import thread/');
  w('wait-for', 'button', 'Import', '--timeout', '30000');
  w('click', 'button', '/^Workspace/');
  w('click', 'menuitemradio', `/^${workspace}/`);
  w('wait-for', 'button', `/^Workspace ${workspace}/`);
}
async function settled() {
  // Until the import's shared files stop growing.
  let last = -1;
  for (let i = 0; i < 40; i++) {
    const n = files(path.join(stateDir, 'data/preview-assets')).length;
    if (n === last && n > 0) break;
    last = n;
    await sleep(2000);
  }
  await sleep(3000);
}

w('seed', 'project', 'keep');
w('seed', 'project', 'doomed');
w('eval', 'window.confirm=()=>true');
w('click', 'button', 'keep');
openImport('doomed');
shot(`${label}-1-import-ready`);
w('click', 'button', 'Import');
w('press', 'Escape');
w('click', 'button', 'doomed', '--right');
w('click', 'menuitem', 'Delete workspace');
const atDelete = state('right after deleting the workspace');
w('click', 'button', 'Threads');
shot(`${label}-2-workspace-deleted`);
await settled();
const finished = state('import settled');
log('IMPORT STILL RUNNING AT DELETE:', atDelete.sharedPageFiles < finished.sharedPageFiles, `(${atDelete.sharedPageFiles} -> ${finished.sharedPageFiles} shared files)`);
shot(`${label}-3-import-settled`);
w('quit');
w('launch');
w('click', 'button', 'Threads');
w('wait-settle', '--timeout', '20000');
state('after restart');
shot(`${label}-4-after-restart`);
// A normal import into the workspace that is still there.
openImport('keep');
w('click', 'button', 'Import');
w('wait-for', 'button', 'Import', '--gone', '--timeout', '60000');
w('wait-settle', '--timeout', '20000');
state('after a normal import into keep');
shot(`${label}-5-normal-import`);
w('cleanup');
log('DONE');
