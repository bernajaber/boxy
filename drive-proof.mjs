// Same user path on the unfixed and the fixed app, recorded from the app's own window.
// Usage, from the root of the checkout under test, with the app launched and `demo` seeded for that task:
//   node drive-proof.mjs <task> <label> <output folder> [save]
// Path 1: send a message, then click "Agent commit" while its turn is starting.
// Path 2 (with `save`): queue a message whose save is made to fail while the agent is answering.
import {execFileSync} from 'node:child_process';
import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const [task, label, out, save] = process.argv.slice(2);
const skill = resolve('.agents/skills/verify-werk');
const lib = f => import(pathToFileURL(`${skill}/lib/${f}`).href);
const w = (...a) => {
  try {
    return JSON.parse(execFileSync(process.execPath, [`${skill}/werkctl.mjs`, ...a, '--task', task], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}));
  } catch (e) {
    return {ok: false, error: String(e.stdout || e.message).slice(0, 500)};
  }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const doctor = w('doctor');
if (!doctor.ok) {
  console.error('doctor failed, stopping', JSON.stringify(doctor).slice(0, 800));
  process.exit(1);
}
mkdirSync(out, {recursive: true});

const {page} = await lib('instance.mjs');
const {press, insertText, click} = await lib('input.mjs');
const {readState} = await lib('state.mjs');
const cdp = await page();
const ev = e => cdp.evaluate(e);
const repo = join(readState().paths.repos, 'demo');
const git = (...a) => execFileSync('git', ['-C', repo, ...a], {encoding: 'utf8'}).trim();
const name = `(b => b.getAttribute('aria-label') || b.title || b.textContent.trim())`;
const at = re => ev(`(() => { const b = [...document.querySelectorAll('button')].find(b => ${re}.test(${name}(b))); if (!b) return null; const r = b.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2, disabled: b.disabled}; })()`);
const clickButton = async re => {
  const p = await at(re);
  if (p) await click(cdp, p.x, p.y);
  return p;
};
const shot = async n => {
  const {data} = await cdp.send('Page.captureScreenshot', {format: 'png'});
  writeFileSync(join(out, `${label}-${n}.png`), Buffer.from(data, 'base64'));
};
const type = async text => {
  await ev(`document.querySelector('[data-composer-input]').focus()`);
  await insertText(cdp, text);
  await sleep(150);
};
const conversation = () => ev(`(document.querySelector('main') ?? document.body).innerText.slice(-1100)`);

let frames = [];
cdp.on('Page.screencastFrame', f => {
  frames.push({at: f.metadata.timestamp, data: f.data});
  cdp.send('Page.screencastFrameAck', {sessionId: f.sessionId}).catch(() => {});
});
const record = async () => {
  frames = [];
  await cdp.send('Page.startScreencast', {format: 'jpeg', quality: 85, maxWidth: 1568, maxHeight: 1010});
};
const stopRecording = async n => {
  await cdp.send('Page.stopScreencast');
  const end = Date.now() / 1000;
  const dir = join(out, `.frames-${label}-${n}`);
  mkdirSync(dir, {recursive: true});
  const list = frames.flatMap((f, i) => {
    writeFileSync(join(dir, `${i}.jpg`), Buffer.from(f.data, 'base64'));
    return [`file '${i}.jpg'`, `duration ${Math.max(0.01, (frames[i + 1]?.at ?? end) - f.at).toFixed(3)}`];
  });
  list.push(`file '${frames.length - 1}.jpg'`);
  writeFileSync(join(dir, 'list.txt'), list.join('\n'));
  execFileSync('/opt/homebrew/bin/ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(dir, 'list.txt'), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=30', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', join(out, `${label}-${n}.mp4`)]);
  rmSync(dir, {recursive: true});
  console.log('recorded', n, frames.length, 'frames');
};

const script = join(out, `.model-${label}.json`);
const run = (title, code) => ({name: 'run_script', args: {title, code}});
writeFileSync(script, JSON.stringify({turns: [
  {expect: 'write a hello file', say: "I'll create it.", tools: [run('Write hello.txt', 'await fs.write("hello.txt", "hello\\n"); return "ok";')]},
  {say: 'Created `hello.txt`.'},
  {expect: 'what does it say', say: 'It says hello.'},
  {say: "I'll commit it.", tools: [run('Commit', 'return await sh("git add hello.txt && git commit -m \'Add hello file\'");')]},
  {say: 'Committed.'},
]}));
console.log('model', w('model', script).ok);
console.log('set-up message', w('send', 'write a hello file').ok, w('wait-settle').ok);
await sleep(3000);
await clickButton('/^No thanks$/');
await clickButton('/^Commit$/');
await sleep(500);
console.log('commits before:', JSON.stringify(git('log', '--format=%s')));

await record();
await sleep(700);
await type('what does it say?');
await press(cdp, 'Enter');
const sentAt = Date.now();
const clicked = await clickButton('/^Agent commit/');
console.log('clicked Agent commit', Date.now() - sentAt, 'ms after Enter', JSON.stringify(clicked));
await sleep(400);
await shot('commit-1-just-after');
await sleep(7000);
w('wait-settle');
await sleep(800);
await shot('commit-2-end');
await stopRecording('commit');
console.log('conversation:', JSON.stringify(await conversation()));
console.log('commits after:', JSON.stringify(git('log', '--format=%s')));
console.log('git status:', JSON.stringify(git('status', '--short')));
const errors = () => [...new Set(JSON.stringify(w('logs', '--tail', '600')).match(/Couldn't (send|save)[^"\\]*/g) ?? [])];
console.log('app log errors:', JSON.stringify(errors()));

if (save) {
  writeFileSync(script, JSON.stringify({turns: [
    {say: 'This answer streams slowly, so there is time to queue another message before it ends.', chunkDelayMs: 350},
    {say: 'Answer to the queued message.'},
  ]}));
  console.log('model', w('model', script).ok);
  // Set up only: messages sent while the agent works wait, instead of the default of steering it.
  console.log('setting', JSON.stringify(await ev(`window.n8nWerk.updateSettings({messageWhileRunning: 'queue'}).then(s => (s ?? {}).messageWhileRunning ?? 'saved')`)));
  await record();
  await type('tell me something long');
  await press(cdp, 'Enter');
  await sleep(3000);
  await type('remember this one [unsaved]');
  await press(cdp, 'Enter');
  await sleep(900);
  await shot('save-1-just-after');
  const id = await ev(`document.querySelector('[data-composer-input]').textContent`);
  console.log('composer text after the failed save:', JSON.stringify(id));
  console.log('screen:', JSON.stringify((await ev('document.body.innerText')).match(/[^\n]*(Couldn.t save|disk full)[^\n]*/g)));
  w('wait-settle');
  await sleep(800);
  await shot('save-2-end');
  await stopRecording('save');
  console.log('conversation:', JSON.stringify(await conversation()));
  console.log('app log errors:', JSON.stringify(errors()));
}
rmSync(script);
process.exit(0);
