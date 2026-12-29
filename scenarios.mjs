// Captures the app: the race, saving the edit first, and an edit in a stopped thread.
// node scenarios.mjs <verify-werk dir> <output dir> <before|after>
import {writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const [skill, out, label] = process.argv.slice(2);
const load = f => import(pathToFileURL(`${skill}/lib/${f}`).href);
const {page} = await load('instance.mjs');
const {click, press, insertText} = await load('input.mjs');
const {call} = await load('seed.mjs');
const cdp = await page();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const FIRST = 'Remember the code BLUE-42';
const SECOND = 'And the second message';
const THIRD = 'Third message';
const EDITED = 'Edited first message';

const data = await call(cdp, 'devData');
if (!data.path.includes('loop-verify-s8b'))
  throw new Error(`not our app: ${data.path}`);

const shot = async name => {
  const r = await cdp.send('Page.captureScreenshot', {format: 'png'});
  writeFileSync(`${out}/${name}.png`, Buffer.from(r.data, 'base64'));
};
const state = () => call(cdp, 'getAppState');
const until = async (check, what, ms = 10_000) => {
  const end = performance.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (performance.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(25);
  }
};
const box = sel =>
  cdp.evaluate(
    `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return {x: r.x + r.width / 2, y: r.y + r.height / 2}; })()`,
  );
/** The messages that started the turns kept by the host, in order. */
const saved = async id => {
  const got = await call(cdp, 'threadEventsSince', [id, -1]);
  const events = Array.isArray(got) ? got : got.events;
  return events.filter(e => e.type === 'turn.started').map(e => e.text);
};
/** The open thread's queue as the host has it. */
const queued = async () => (await call(cdp, 'getSession')).queued.map(m => m.text);
const idle = id =>
  until(async () => {
    const t = (await state()).threads.find(x => x.id === id);
    return t?.status === 'idle';
  }, 'thread idle');
const focus = async () => {
  const b = await until(() => box('[data-composer-input]'), 'composer');
  await click(cdp, b.x, b.y);
};
const settled = async (id, n) => {
  await until(async () => (await saved(id)).length === n, `${n} saved turns`);
  await idle(id);
  await sleep(300);
};

// Everything that looks like a refusal, even if it is only shown for a moment.
const WATCH = `(() => {
  window.__seen = [];
  window.__watch?.disconnect();
  window.__watch = new MutationObserver(() => {
    const m = document.body.innerText.match(/(The agent is still working|Wait for the agent to finish before editing)\\.?/g);
    for (const x of m ?? []) if (!window.__seen.includes(x)) window.__seen.push(x);
  });
  window.__watch.observe(document.body, {childList: true, subtree: true, characterData: true});
})()`;
await cdp.evaluate(WATCH);

const project = (await state()).workspaces.find(w => w.name === 's8b-demo');
if (!project) throw new Error('seed the project s8b-demo first');


const visible = () => cdp.evaluate(`[...document.querySelectorAll('main, body')].at(-1).innerText`);
async function prepare() {
  const known = new Set((await state()).threads.map(t => t.id));
  await call(cdp, 'newThread', [project.id]);
  await sleep(300);
  await focus();
  await press(cdp, 'Meta+A');
  await press(cdp, 'Backspace');
  await insertText(cdp, FIRST);
  await press(cdp, 'Enter');
  const id = await until(async () => (await state()).threads.find(t => !known.has(t.id))?.id, 'new thread');
  ours.add(id);
  await settled(id, 1);
  await focus();
  await insertText(cdp, SECOND);
  await press(cdp, 'Enter');
  await settled(id, 2);
  await until(async () => {
    if (await box('textarea[aria-label="Edit message"]')) return true;
    await cdp.evaluate(`document.querySelector('button[aria-label="Edit message"]')?.click()`);
    await sleep(150);
    return false;
  }, 'edit box');
  await press(cdp, 'Meta+A');
  await insertText(cdp, EDITED);
  return id;
}
const dismiss = () => cdp.evaluate(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'No thanks')?.click()`);
await dismiss();
await sleep(500);
await cdp.send('Emulation.setDeviceMetricsOverride', {width: 1280, height: 1100, deviceScaleFactor: 1, mobile: false});
await sleep(300);
const results = [];
const ours = new Set();
/** Another test driving this same app would spoil the captures, so stop as soon as a thread or message isn't ours. */
const onlyOurs = async (id, texts) => {
  const strange = (await state()).threads.filter(t => !ours.has(t.id));
  const now = await saved(id);
  if (strange.length || now.some(t => !texts.includes(t)))
    throw new Error(`something else used this app: ${strange.length} other threads, saved ${JSON.stringify(now)}`);
};
const REPEATS = Array.from({length: 10}, (_, i) => `save-first-repeat-${i + 1}`);
for (const scenario of ['race', 'save-first', 'idle', ...REPEATS]) {
  const name = scenario.startsWith('save-first') ? 'save-first' : scenario;
  const repeat = scenario !== name;
  let setupRetries = 0;
  // Only the setup is tried again, never the edit itself.
  const id = await prepare().catch(err => {
    setupRetries++;
    console.error(`setup of ${scenario} failed, trying once more: ${err.message}`);
    return prepare();
  });
  await onlyOurs(id, [FIRST, SECOND]);
  const r = {name: scenario, setupRetries, before: await saved(id)};
  if (name !== 'idle') {
    await focus();
    await insertText(cdp, THIRD);
    await sleep(150);
  }
  if (!repeat) await shot(label + '-' + name + '-1-ready');
  const b = await until(() => box('button[aria-label="Save and resend"]'), 'save button');
  await cdp.evaluate('window.__seen = []');
  if (name === 'race') await Promise.all([press(cdp, 'Enter'), click(cdp, b.x, b.y)]);
  else {
    await click(cdp, b.x, b.y);
    if (name === 'save-first') {
      await cdp.evaluate(`document.querySelector('[data-composer-input]').focus()`);
      await press(cdp, 'Enter');
    }
  }
  await sleep(1200);
  await idle(id);
  await sleep(300);
  r.after = await saved(id);
  r.queueAfter = await queued();
  r.errorsShown = await cdp.evaluate('window.__seen');
  r.composer = await cdp.evaluate(`document.querySelector('[data-composer-input]')?.innerText ?? null`);
  await dismiss();
  await sleep(400);
  if (!repeat) await shot(label + '-' + name + '-2-result');
  if (name === 'race') {
    await cdp.evaluate('window.__old = true');
    await cdp.send('Page.reload');
    await sleep(4000);
    r.pageWasReloaded = (await cdp.evaluate('window.__old === undefined'));
    await dismiss();
    await sleep(400);
    r.savedAfterReload = await saved(id);
    r.shownAfterReload = [FIRST, SECOND, THIRD].map(async t => (await visible()).includes(t));
    r.shownAfterReload = await Promise.all(r.shownAfterReload);
    await shot(label + '-race-3-reloaded');
    await cdp.evaluate(WATCH);
  }
  await onlyOurs(id, [FIRST, SECOND, THIRD, EDITED]);
  results.push(r);
  writeFileSync(out + '/' + label + '-scenarios.json', JSON.stringify(results, null, 2));
}
console.log(JSON.stringify(results));
cdp.close();
