// Live reproduction in a disposable dev app. Run from the checkout root: node <this file> <label>
// The app is killed while it saves a page, reopened, and asked to optimize storage through its own IPC method.
// Last line is KEPT or DELETED.
import {execFileSync} from 'node:child_process';
import {cpSync, existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const label = process.argv[2] ?? 'run';
const task = `half-saved-${label}`;
const raw = (...args) =>
  JSON.parse(execFileSync(process.execPath, ['.agents/skills/verify-werk/werkctl.mjs', ...args, '--task', task], {encoding: 'utf8', maxBuffer: 1 << 28}));
const w = (...args) => {
  const res = raw(...args);
  if (!res.ok) throw new Error(`${args.join(' ')}: ${JSON.stringify(res)}`);
  return res;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FILES = 450;

try {
  const {stateDir} = w('launch', '--fresh');
  const data = join(stateDir, 'data');
  const assets = join(data, 'preview-assets');
  const stored = () => (existsSync(assets) ? readdirSync(assets).filter(n => n.endsWith('.gz')) : []);
  w('seed', 'project', 'demo');

  const hello = join(stateDir, 'hello.json');
  writeFileSync(hello, JSON.stringify({turns: [{say: 'Ready.'}]}));
  w('model', hello);
  const {thread} = w('send', 'hello');
  w('wait-settle', '--timeout', '60000');

  const folder = `.boxy/pages/${thread}/site`;
  const built = join(stateDir, 'repos', 'demo', folder);
  mkdirSync(built, {recursive: true});
  writeFileSync(join(built, 'index.html'), '<!doctype html><title>Launch plan</title><h1>Launch plan</h1><p>Draft, review, ship.</p>');
  for (let i = 0; i < FILES; i++) {
    let body = `// part ${i}\n`;
    while (body.length < 60_000) body += `${Math.random()}\n`;
    writeFileSync(join(built, `part-${String(i).padStart(3, '0')}.js`), body);
  }
  const show = join(stateDir, 'show.json');
  writeFileSync(show, JSON.stringify({turns: [
    {say: 'Here is the plan.', tools: [{name: 'call_tool', args: {namespace: 'display', tool: 'show_page', arguments: {title: 'Launch plan', dir: folder}}}]},
    {say: 'The launch plan is above.'},
  ]}));
  w('model', show);
  const second = w('send', 'show me the plan');
  const until = Date.now() + 60_000;
  while (stored().length < 5 && Date.now() < until) await sleep(2);
  const seenAtKill = stored().length;
  if (!seenAtKill) {
    console.log('threads:', readdirSync(join(data, 'threads')), 'sent to', thread, 'then', second.thread);
    console.log(JSON.stringify(raw('requests', '--last', '3')).slice(0, 6000));
    raw('screenshot', 'no-page-saved');
  }
  w('force-quit');

  const previews = join(data, 'threads', thread, 'previews');
  const key = existsSync(previews) && readdirSync(previews).find(n => !n.endsWith('.thumbs'));
  if (!key) throw new Error('No page folder: no verdict');
  const dir = join(previews, key);
  const list = existsSync(join(dir, 'manifest.json'));
  const before = stored();
  console.log(`killed mid-save: stored ${before.length} (${seenAtKill} when the kill was sent), plain files left ${readdirSync(dir).length}, list written: ${list}`);
  if (list || !before.length) throw new Error('The kill did not land mid-save: no verdict');

  const old = new Date(Date.now() - 2 * 3600_000);
  for (const f of before) utimesSync(join(assets, f), old, old);
  if (process.env.SNAPSHOT) cpSync(data, process.env.SNAPSHOT, {recursive: true, preserveTimestamps: true});
  const after = join(stateDir, 'after.json');
  writeFileSync(after, JSON.stringify({turns: [{say: 'I was interrupted.'}, {say: 'Done.'}]}));
  w('launch', '--model', after);
  w('wait-settle', '--timeout', '60000');
  console.log(`after reopening: stored ${stored().length}, page folder there: ${existsSync(dir)}, list: ${existsSync(join(dir, 'manifest.json'))}`);
  w('screenshot', 'conversation-alive-before-optimize');

  const {value} = w('call', 'accountOptimizeStorage');
  console.log('optimize storage said:', JSON.stringify(value));
  const left = before.filter(f => stored().includes(f)).length;
  console.log(`stored files of the page after optimize storage: ${left} of ${before.length}`);
  console.log('conversation folder still there:', existsSync(join(data, 'threads', thread)));
  w('screenshot', 'conversation-alive-after-optimize');
  console.log(left === before.length ? 'KEPT' : 'DELETED');
} finally {
  mkdirSync(join(here, label), {recursive: true});
  const ev = join('.n8n-loop/evidence', task);
  if (existsSync(ev)) cpSync(ev, join(here, label), {recursive: true});
  raw('cleanup');
}
