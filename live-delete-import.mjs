// Live run in a disposable dev app: node <this file> <label>, from the checkout root.
// Plan conversation (kept), an import of it, and a budget conversation that is deleted.
// 1st clean-up runs with the plan's manifest damaged, 2nd after it is repaired.
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const label = process.argv[2] ?? 'run';
const task = `page-cleanup-${label}`;
const INSPECT = 9790;
process.env.LOOPCTL_ELECTRON_ARGS = `--no-sandbox --disable-gpu --inspect=${INSPECT}`;
const w = (...args) => {
  let out;
  try {
    out = execFileSync(process.execPath, [process.env.WERKCTL ?? '.agents/skills/verify-werk/werkctl.mjs', ...args, '--task', task], {encoding: 'utf8'});
  } catch (e) {
    throw new Error(`${args.join(' ').slice(0, 200)}: ${e.stdout}`);
  }
  return JSON.parse(out);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The native file picker can't be driven: answer it, in this test app only, with our file. */
async function answerPicker(file) {
  const [t] = await (await fetch(`http://127.0.0.1:${INSPECT}/json`)).json();
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((ok, no) => ((ws.onopen = ok), (ws.onerror = no)));
  const res = await new Promise(ok => {
    ws.onmessage = m => ok(JSON.parse(m.data));
    ws.send(JSON.stringify({id: 1, method: 'Runtime.evaluate', params: {includeCommandLineAPI: true, returnByValue: true, expression:
      `(() => { const {dialog} = (typeof require === 'function' ? require : process.mainModule.require)('electron'); dialog.showOpenDialog = async () => ({canceled: false, filePaths: [${JSON.stringify(file)}]}); return 'stubbed'; })()`}}));
  });
  ws.close();
  if (res.result?.result?.value !== 'stubbed') throw new Error('picker: ' + JSON.stringify(res));
}

try {
  const {stateDir} = w('launch', '--fresh');
  w('doctor');
  const data = join(stateDir, 'data');
  const assets = join(data, 'preview-assets');
  const count = () => readdirSync(assets).filter(n => n.endsWith('.gz')).length;
  const listOf = id => {
    const dir = join(data, 'threads', id, 'previews');
    const key = readdirSync(dir).find(n => !n.endsWith('.thumbs'));
    return join(dir, key, 'manifest.json');
  };
  w('seed', 'project', 'demo');
  w('model', join(here, 'two-pages.json'));
  const plan = w('send', 'show me the plan').thread;
  w('wait-settle', '--timeout', '60000');

  // Setup: the export's bytes, without the native save dialog.
  const b64 = w('eval', `(async () => { const s = await window.n8nWerk.prepareThreadExport('${plan}'); const b = await window.n8nWerk.readThreadExport(s.token); let t = ''; for (const x of b) t += String.fromCharCode(x); return btoa(t); })()`).value;
  const bundle = join(stateDir, 'plan.loopthread');
  writeFileSync(bundle, Buffer.from(b64, 'base64'));

  await answerPicker(bundle);
  w('press', 'Meta+K');
  w('insert', 'Import thread');
  w('wait-for', 'option', '/Import thread/');
  w('press', 'Enter');
  w('wait-for', 'button', 'Import');
  const enabled = w('eval', `![...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Import').disabled`).value;
  if (!enabled) {
    w('click', 'button', '/^Workspace /');
    const s = w('snapshot', '--interactive');
    const role = /(option|menuitemradio|menuitem) "demo/.exec(JSON.stringify(s).replaceAll('\\"', '"'))?.[1];
    if (!role) throw new Error('No demo choice: ' + JSON.stringify(s).slice(0, 3000));
    w('click', role, '/^demo/');
  }
  w('screenshot', 'import-dialog');
  w('click', 'button', 'Import');
  w('wait-for', 'button', 'Import', '--gone');
  w('wait-settle', '--timeout', '30000');
  const state = () => w('call', 'getAppState').value;
  const threadsOf = s => s.threads ?? s.workspaces.flatMap(x => x.threads ?? []);
  const imported = threadsOf(state()).find(t => t.id !== plan).id;
  console.log('imported page has a saved list:', existsSync(listOf(imported)));
  w('screenshot', 'imported-page-shown');

  w('call', 'newThread', JSON.stringify([state().workspaces.find(x => x.name === 'demo').id]));
  w('wait-settle', '--timeout', '30000');
  const budget = w('send', 'show me the budget').thread;
  w('wait-settle', '--timeout', '60000');
  w('screenshot', 'budget-page-before-delete');
  if (new Set([plan, imported, budget]).size !== 3) throw new Error('Expected three conversations');
  console.log('page files, plan + budget:', count());

  // Delete the budget conversation from Overview.
  w('call', 'renameThread', JSON.stringify([budget, 'Budget conversation']));
  w('click', 'button', 'Overview');
  w('wait-settle', '--timeout', '30000');
  w('eval', 'window.confirm = () => true');
  const at = w('eval', `(() => { const li = [...document.querySelectorAll('li')].find(l => l.textContent.includes('Budget conversation') && l.querySelector('[aria-label="Delete thread"]')); const r = li.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2].map(Math.round).join(','); })()`).value;
  w('click', '--at', at, '--right');
  w('press', 'Escape');
  const del = w('eval', `(() => { const li = [...document.querySelectorAll('li')].find(l => l.textContent.includes('Budget conversation') && l.querySelector('[aria-label="Delete thread"]')); const r = li.querySelector('[aria-label="Delete thread"]').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2].map(Math.round).join(','); })()`).value;
  w('click', '--at', del);
  for (let i = 0; i < 20 && existsSync(join(data, 'threads', budget)); i++) await sleep(500);
  if (existsSync(join(data, 'threads', budget))) throw new Error('Budget conversation was not deleted');
  w('screenshot', 'budget-conversation-deleted');
  console.log('budget conversation deleted: true');

  const list = listOf(plan);
  const good = join(stateDir, 'manifest.good');
  copyFileSync(list, good);
  const cleanUp = async name => {
    const old = new Date(Date.now() - 2 * 3600_000);
    for (const f of readdirSync(assets)) utimesSync(join(assets, f), old, old);
    const marker = join(data, 'worktrees', randomUUID(), randomUUID());
    mkdirSync(marker, {recursive: true});
    const stale = new Date(Date.now() - 48 * 3600_000);
    utimesSync(marker, stale, stale);
    const before = count();
    w('launch');
    w('doctor');
    for (let i = 0; i < 45 && existsSync(marker); i++) await sleep(2000);
    if (existsSync(marker)) throw new Error('Clean-up did not run: no verdict');
    await sleep(5000);
    console.log(`clean-up with ${name}: page files ${before} -> ${count()}`);
    const warned = readFileSync(join(stateDir, 'logs', 'app.log'), 'utf8').split('\n').filter(l => l.includes('Kept all shared page files'));
    console.log('  warning:', warned[0] ?? 'none');
    return count();
  };

  w('quit');
  writeFileSync(list, readFileSync(good, 'utf8').slice(0, 40));
  const paused = await cleanUp('the plan list damaged');
  w('quit');
  copyFileSync(good, list);
  const resumed = await cleanUp('the plan list repaired');

  for (const [id, name] of [[plan, 'plan-page-after-both-clean-ups'], [imported, 'imported-page-after-both-clean-ups']]) {
    w('call', 'openThread', JSON.stringify([id]));
    w('reload');
    w('wait-settle', '--timeout', '30000');
    w('screenshot', name);
  }
  mkdirSync(join(here, label), {recursive: true});
  console.log(paused === 2 && resumed === 1 ? 'PASS' : 'FAIL');
} finally {
  try { w('screenshot', 'last-state'); } catch {}
  mkdirSync(join(here, label), {recursive: true});
  cpSync(join('.n8n-loop/evidence', task), join(here, label), {recursive: true});
  w('cleanup');
}
