// Live reproduction in a disposable dev app. Run from the checkout root: node <this file> <label>
// Last line is KEPT or DELETED: what the app's own start-up clean-up did to a live page with a damaged manifest.
import {execFileSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const label = process.argv[2] ?? 'run';
const task = `page-cleanup-${label}`;
const w = (...args) => {
  const out = execFileSync(process.execPath, [process.env.WERKCTL ?? '.agents/skills/verify-werk/werkctl.mjs', ...args, '--task', task], {encoding: 'utf8'});
  const res = JSON.parse(out);
  if (!res.ok) throw new Error(`${args.join(' ')}: ${out}`);
  return res;
};
const show = name => {
  w('doctor');
  w('reload');
  w('wait-settle', '--timeout', '30000');
  w('screenshot', name);
};

try {
  const {stateDir} = w('launch', '--fresh');
  const data = join(stateDir, 'data');
  const assets = join(data, 'preview-assets');
  w('doctor'); // stops here if another checkout's app answers on our port
  w('seed', 'project', 'demo');
  w('model', join(here, 'show-page.json'));
  const {thread} = w('send', 'show me the plan');
  w('wait-settle', '--timeout', '60000');

  const previews = join(data, 'threads', thread, 'previews');
  const key = readdirSync(previews).find(n => existsSync(join(previews, n, 'manifest.json')));
  const manifest = join(previews, key, 'manifest.json');
  const good = join(stateDir, 'manifest.good');
  copyFileSync(manifest, good);
  const damage = () => writeFileSync(manifest, readFileSync(good, 'utf8').slice(0, 40));

  damage();
  copyFileSync(good, manifest);
  show('control-repaired-without-clean-up');

  w('quit');
  damage();
  const old = new Date(Date.now() - 2 * 3600_000);
  const files = readdirSync(assets).filter(n => n.endsWith('.gz'));
  for (const f of files) utimesSync(join(assets, f), old, old);
  // An old, empty worktree folder no project knows: the same clean-up removes it before it sweeps page files.
  const marker = join(data, 'worktrees', randomUUID(), randomUUID());
  mkdirSync(marker, {recursive: true});
  const stale = new Date(Date.now() - 48 * 3600_000);
  utimesSync(marker, stale, stale);
  console.log('page files before clean-up:', files.length);

  w('launch');
  if (!existsSync(marker)) throw new Error('Marker gone before clean-up: no verdict');
  // Clean-up starts 30 s after the app does.
  for (let i = 0; i < 45 && existsSync(marker); i++)
    await new Promise(r => setTimeout(r, 2000));
  if (existsSync(marker)) throw new Error('Clean-up did not run: no verdict');
  await new Promise(r => setTimeout(r, 5000));
  console.log('clean-up ran: true');
  const left = files.filter(f => existsSync(join(assets, f))).length;
  console.log('page files after clean-up:', left);
  console.log('conversation folder still there:', existsSync(join(data, 'threads', thread)));

  copyFileSync(good, manifest);
  show('repaired-after-clean-up');
  mkdirSync(join(here, label), {recursive: true});
  cpSync(join(process.env.EVIDENCE_ROOT ?? '.n8n-loop/evidence', task), join(here, label), {recursive: true});
  console.log(left === files.length ? 'KEPT' : 'DELETED');
} finally {
  w('cleanup');
}
