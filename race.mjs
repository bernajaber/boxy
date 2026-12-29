// Saves an edit of the first message while a new message is being sent, in the real app, once per fresh thread.
// node race.mjs <verify-werk dir> <output dir> <label> <attempts>
// Needs LOOPCTL_STATE_ROOT to name an isolated instance whose path contains "loop-verify-s8b".
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';

const [skill, out, label, count] = process.argv.slice(2);
const load = f => import(pathToFileURL(`${skill}/lib/${f}`).href);
const {page} = await load('instance.mjs');
const {click, press, insertText} = await load('input.mjs');
const {call} = await load('seed.mjs');
const cdp = await page();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const DELAYS = [0, 5, 10, 20, 30];
const FIRST = 'Remember the code BLUE-42';
const SECOND = 'And the second message';
const THIRD = 'Third message';
const EDITED = 'Edited first message';

const data = await call(cdp, 'devData');
if (!data.path.includes('loop-verify-s8b'))
  throw new Error(`not our app: ${data.path}`);

const file = `${out}/${label}-race.json`;
const results = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).results : [];
const save = () => {
  const valid = results.filter(r => !r.scriptError);
  writeFileSync(
    file,
    JSON.stringify(
      {
        label,
        attempts: results.length,
        valid: valid.length,
        lostConversation: valid.filter(r => r.lost).length,
        lostEdit: valid.filter(r => r.outcome === 'conversation and edit lost').length,
        outcomes: Object.fromEntries(
          [...new Set(valid.map(r => r.outcome))].map(o => [
            o,
            valid.filter(r => r.outcome === o).length,
          ]),
        ),
        results,
      },
      null,
      2,
    ),
  );
};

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
await cdp.evaluate(`(() => {
  window.__seen = [];
  window.__watch?.disconnect();
  window.__watch = new MutationObserver(() => {
    const m = document.body.innerText.match(/(The agent is still working|Wait for the agent to finish before editing)\\.?/g);
    for (const x of m ?? []) if (!window.__seen.includes(x)) window.__seen.push(x);
  });
  window.__watch.observe(document.body, {childList: true, subtree: true, characterData: true});
})()`);

const project = (await state()).workspaces.find(w => w.name === 's8b-demo');
if (!project) throw new Error('seed the project s8b-demo first');

for (let i = 0; i < Number(count); i++) {
  const n = results.length;
  const delay = DELAYS[n % DELAYS.length];
  const r = {n, delayMs: delay};
  try {
    const known = new Set((await state()).threads.map(t => t.id));
    await call(cdp, 'newThread', [project.id]);
    await sleep(300);
    await focus();
    await press(cdp, 'Meta+A');
    await press(cdp, 'Backspace');
    await insertText(cdp, FIRST);
    await press(cdp, 'Enter');
    const id = await until(
      async () => (await state()).threads.find(t => !known.has(t.id))?.id,
      'new thread',
    );
    r.threadId = id;
    await settled(id, 1);
    await focus();
    await insertText(cdp, SECOND);
    await press(cdp, 'Enter');
    await settled(id, 2);
    r.before = await saved(id);
    r.queueBefore = await queued();

    // The button can be moving while the transcript scrolls, so press it until the box is there.
    await until(async () => {
      if (await box('textarea[aria-label="Edit message"]')) return true;
      await cdp.evaluate(`document.querySelector('button[aria-label="Edit message"]')?.click()`);
      await sleep(150);
      return false;
    }, 'edit box');
    await press(cdp, 'Meta+A');
    await insertText(cdp, EDITED);
    await focus();
    await insertText(cdp, THIRD);
    await sleep(150);
    const b = await until(() => box('button[aria-label="Save and resend"]'), 'save button');
    await cdp.evaluate('window.__seen = []');

    const sent = press(cdp, 'Enter');
    if (delay) await sleep(delay);
    const pressed = click(cdp, b.x, b.y);
    await Promise.all([sent, pressed]);
    await sleep(1200);
    await idle(id);
    await sleep(300);

    r.after = await saved(id);
    r.errorsShown = await cdp.evaluate('window.__seen');
    r.composer = await cdp.evaluate(`document.querySelector('[data-composer-input]')?.innerText ?? null`);
    r.queueAfter = await queued();
    r.editBoxStillOpen = Boolean(await box('textarea[aria-label="Edit message"]'));
    const has = t => r.after.includes(t);
    r.outcome = has(EDITED)
      ? has(THIRD) ? 'edited, third kept' : 'edited, third not in thread'
      : has(FIRST) && has(SECOND)
        ? 'conversation kept'
        : 'conversation and edit lost';
    r.lost = r.outcome === 'conversation and edit lost';
    if (r.lost && !results.some(x => x.lost)) await shot(`${label}-race-first-loss`);
  } catch (err) {
    r.scriptError = String(err?.message ?? err);
    await shot(`${label}-race-script-error-${n}`).catch(() => {});
  }
  results.push(r);
  save();
}

const {results: _, ...summary} = JSON.parse(readFileSync(file, 'utf8'));
console.log(JSON.stringify(summary));
cdp.close();
