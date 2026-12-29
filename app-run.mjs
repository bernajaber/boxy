// The whole scenario in the real app. Run from the repo root: node <proof>/app-run.mjs before|after
// It tests whatever archive-purge.ts is checked out; "before" needs the version from HEAD (3ee3f4ad0).
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const label = process.argv[2];
const out = [];
const say = text => {
  out.push(text);
  writeFileSync(join(here, `app-${label}.txt`), out.join('\n') + '\n');
};
const node = args => execFileSync(process.execPath, args, {encoding: 'utf8', timeout: 150_000}).trim();
const werk = (...args) => node(['.agents/skills/verify-werk/werkctl.mjs', ...args, '--task', `s2-${label}`]);
const sleep = ms => new Promise(done => setTimeout(done, ms));

const source = readFileSync('packages/host/src/threads/archive-purge.ts');
say(`archive-purge.ts sha256 ${createHash('sha256').update(source).digest('hex').slice(0, 16)}`);

werk('cleanup');
werk('launch', '--fresh');
const project = JSON.parse(werk('seed', 'project', 'demo'));
const data = join(dirname(dirname(project.path)), 'data');
const db = (...args) => node([join(here, 'app-db.mjs'), data, ...args]);
const gc = () =>
  readFileSync(join(data, '../logs/app.log'), 'utf8').split('\n').filter(l => /Storage GC|sweep skipped/.test(l));
const files = () =>
  ['threads', 'worktrees']
    .flatMap(dir => readdirSync(join(data, dir), {recursive: true, withFileTypes: true}))
    .filter(e => e.isFile() || e.name.endsWith('-wt'))
    .map(e => join(e.parentPath, e.name).slice(data.length + 1) + (e.isFile() ? '' : '/'))
    .sort()
    .join('\n');

say('1. The database refuses to save thread records: ' + db('refuse'));
werk('model', '.agents/skills/verify-werk/scripts/hello.json');
const id = JSON.parse(werk('send', 'hi')).thread;
werk('wait-settle', '--timeout', '60000');
werk('screenshot', `${label}-1-conversation`);
say('2. Sent "hi", got an answer:\n' + db('show', id));
const state = JSON.parse(
  werk('eval', `window.n8nWerk.getAppState().then(s => JSON.stringify(s.threads.find(t => t.id === '${id}')))`),
);
writeFileSync(join(here, 'thread-record.json'), state.value);

const gone = '00000000-0000-4000-8000-00000000de1e';
say(`3. Control, a deletion record for thread ${gone}: ` + db('deleted', gone));
werk('quit');
const old = new Date('2026-12-28T00:00:00');
const plant = (path, text) => {
  mkdirSync(join(data, dirname(path)), {recursive: true});
  writeFileSync(join(data, path), text);
};
plant(`threads/${id}/notes.txt`, 'only-copy');
plant(`threads/${gone}/notes.txt`, 'leftover');
plant('worktrees/lost-ws/lost-wt/app/.env', 'KEY=only-copy');
mkdirSync(join(data, 'worktrees/lost-ws/empty-wt/app'), {recursive: true});
for (const name of readdirSync(join(data, 'threads')).filter(n => n.startsWith(id) || n === gone))
  utimesSync(join(data, 'threads', name), old, old);
for (const name of ['lost-wt', 'empty-wt']) utimesSync(join(data, 'worktrees/lost-ws', name), old, old);

werk('launch');
say(`4. App reopened, clean-ups so far: ${gc().length}\n${db('show', id)}\n${files()}`);
for (const end = Date.now() + 75_000; !gc().length && Date.now() < end; ) await sleep(1000);
await sleep(1000);
say('5. App log: ' + gc().join('\n'));
say(`6. After the clean-up\n${db('show', id)}\n${files() || '(no files)'}`);

say('7. The missing record is put back: ' + db('restore', id, join(here, 'thread-record.json')));
werk('quit');
werk('launch');
werk('click', 'button', '/^Fake title/', '--nth', '0');
werk('wait-settle', '--timeout', '30000');
werk('screenshot', `${label}-2-record-back`);
say('8. Reopened and clicked the conversation:\n' + db('show', id));
werk('cleanup');
