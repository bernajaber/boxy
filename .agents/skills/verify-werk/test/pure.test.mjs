// Unit tests for werkctl's pure helpers: argument parsing, accessibility lookups, key parsing, script format.
import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  chunks,
  contentText,
  lastInput,
  matchesExpect,
  validateScript,
  valueFor,
} from '../fake-model/script.mjs';
import {
  nameMatcher,
  numberFlag,
  parseArgs,
  parsePoint,
  pointIn,
  shotLabel,
} from '../lib/args.mjs';
import {findNodes, formatTree, suggestions} from '../lib/ax.mjs';
import {parseKey} from '../lib/input.mjs';

test('parseArgs splits positionals, value flags and boolean flags', () => {
  const {command, positionals, flags} = parseArgs([
    'click',
    'button',
    'Send',
    '--nth',
    '1',
    '--double',
    '--task=demo',
  ]);

  assert.equal(command, 'click');
  assert.deepEqual(positionals, ['button', 'Send']);
  assert.equal(flags.nth, '1');
  assert.equal(flags.double, true);
  assert.equal(flags.task, 'demo');
  assert.equal(numberFlag(flags, 'nth', 0), 1);
  assert.equal(numberFlag(flags, 'timeout', 5000), 5000);
  assert.throws(() => numberFlag({nth: 'x'}, 'nth', 0), /must be a number/);
});

test('parseArgs: --cancel takes no value, so the flag after it is still read', () => {
  const {flags} = parseArgs([
    'drag',
    'tab',
    'notes.md',
    '--to',
    '10,20',
    '--cancel',
    '--task',
    'demo',
  ]);

  assert.equal(flags.cancel, true);
  assert.equal(flags.task, 'demo');
});

test('parseArgs: --show takes no value, so --fresh after it is still read', () => {
  const {command, flags} = parseArgs(['launch', '--show', '--fresh']);

  assert.equal(command, 'launch');
  assert.equal(flags.show, true);
  assert.equal(flags.fresh, true);
});

test('shotLabel refuses a --shot with no label, or with the next flag taken for one', () => {
  const flagsOf = (...argv) => parseArgs(['drag', ...argv]).flags;

  assert.equal(shotLabel(flagsOf('--to', '10,20')), undefined);
  assert.equal(shotLabel(flagsOf('--shot', 'outline', '--cancel')), 'outline');
  assert.throws(() => shotLabel(flagsOf('--shot', '--cancel')), /--shot takes/);
  assert.throws(() => shotLabel(flagsOf('--shot')), /--shot takes/);
  assert.throws(() => shotLabel(flagsOf('--shot=')), /--shot takes/);
});

test('parsePoint reads "x,y" and nothing else', () => {
  assert.deepEqual(parsePoint('1030,780'), {x: 1030, y: 780});
  assert.deepEqual(parsePoint(' 10.5 , -4 '), {x: 10.5, y: -4});
  assert.equal(parsePoint('e123'), null);
  assert.equal(parsePoint('10'), null);
  assert.equal(parsePoint('10,'), null);
  assert.equal(parsePoint(true), null);
});

test('pointIn is the middle of a box, or a tenth of the way in from an edge', () => {
  const box = {x: 100, y: 200, width: 400, height: 300};

  assert.deepEqual(pointIn(box), {x: 300, y: 350});
  assert.deepEqual(pointIn(box, 'left'), {x: 140, y: 350});
  assert.deepEqual(pointIn(box, 'right'), {x: 460, y: 350});
  assert.deepEqual(pointIn(box, 'top'), {x: 300, y: 230});
  assert.deepEqual(pointIn(box, 'bottom'), {x: 300, y: 470});
  assert.throws(() => pointIn(box, 'rigth'), /--edge takes/);
  assert.throws(() => pointIn(box, true), /--edge takes/);
});

test('nameMatcher is exact unless given /regex/flags', () => {
  assert.equal(nameMatcher('Inbox')('Inbox 1'), false);
  assert.equal(nameMatcher('/^Inbox/')('Inbox 1'), true);
  assert.equal(nameMatcher('/inbox/i')('Inbox'), true);
});

const node = (nodeId, parentId, role, name, extra = {}) => ({
  nodeId: String(nodeId),
  parentId: parentId === null ? undefined : String(parentId),
  backendDOMNodeId: nodeId,
  role: {value: role},
  name: {value: name},
  childIds: [],
  ...extra,
});

function tree() {
  const nodes = [
    node(1, null, 'RootWebArea', 'Boxy'),
    node(2, 1, 'button', 'Inbox 1'),
    node(3, 1, 'button', 'Settings'),
    node(4, 1, 'DisclosureTriangle', 'Worked for 1s', {
      properties: [{name: 'expanded', value: {value: false}}],
    }),
    node(5, 1, 'button', 'Hidden', {ignored: true}),
    node(6, 1, 'textbox', 'Message', {
      properties: [{name: 'focused', value: {value: true}}],
    }),
  ];

  nodes[0].childIds = ['2', '3', '4', '5', '6'];

  return nodes;
}

test('findNodes matches role and name, exact or regex, and skips ignored nodes', () => {
  const nodes = tree();

  assert.equal(findNodes(nodes, 'button', 'Inbox').length, 0);
  assert.equal(findNodes(nodes, 'button', '/^Inbox/').length, 1);
  assert.equal(findNodes(nodes, 'BUTTON', 'Settings').length, 1);
  assert.equal(findNodes(nodes, '/Disclosure/', '/Worked/').length, 1);
  assert.equal(findNodes(nodes, 'button', 'Hidden').length, 0);
  assert.equal(findNodes(nodes, 'button').length, 2);
});

test('suggestions offers close names when a lookup misses', () => {
  const near = suggestions(tree(), 'button', 'Inbox');

  assert.ok(near.includes('button "Inbox 1"'));
});

test('formatTree prints role, name, states and refs', () => {
  const lines = formatTree(tree(), {interactive: true});

  assert.ok(lines.some(l => l.includes('button "Settings" [e3]')));
  assert.ok(lines.some(l => l.includes('"Worked for 1s" (collapsed)')));
  assert.ok(lines.some(l => l.includes('textbox "Message" (focused) [e6]')));
  assert.ok(!lines.some(l => l.includes('Hidden')));
});

test('parseKey handles modifiers and named keys', () => {
  const k = parseKey('Meta+K');

  assert.equal(k.modifiers, 4);
  assert.equal(parseKey('Enter').key, 'Enter');
  assert.equal(parseKey('Shift+Tab').modifiers, 8);
  assert.throws(() => parseKey('Hyper+K'), /unknown modifier/);
});

test('validateScript accepts good turns and names bad ones', () => {
  assert.deepEqual(validateScript({turns: [{say: 'hi'}]}), []);
  assert.deepEqual(
    validateScript({turns: [{tools: [{name: 'write_file', args: {}}]}]}),
    [],
  );

  assert.ok(validateScript({}).length > 0);
  assert.ok(validateScript({turns: [{nope: 1}]}).length > 0);
});

test('matchesExpect, contentText and lastInput read what the model just got', () => {
  assert.equal(matchesExpect('hello', 'say hello there'), true);
  assert.equal(matchesExpect('/^say/i', 'Say hi'), true);
  assert.equal(matchesExpect('bye', 'hi'), false);
  assert.equal(contentText([{type: 'text', text: 'a'}, 'b']), 'ab');

  const last = lastInput([
    {role: 'system', content: 'sys'},
    {role: 'user', content: 'hi'},
    {role: 'assistant', content: 'calling'},
    {role: 'tool', content: 'Answer: SQLite'},
  ]);

  assert.deepEqual(last, {role: 'tool', text: 'Answer: SQLite'});
});

test('chunks and valueFor', () => {
  assert.deepEqual(chunks('abcdef', 4), ['abcd', 'ef']);

  const v = valueFor({
    type: 'object',
    properties: {title: {type: 'string'}, n: {type: 'number'}},
    required: ['title', 'n'],
  });

  assert.equal(typeof v.title, 'string');
  assert.equal(typeof v.n, 'number');
});

test('liveServer: only local MCP servers are allowed in the app under test', async () => {
  const {liveServer, SERVICE_ENV, MODEL_ENV} =
    await import('../lib/instance.mjs');

  assert.equal(liveServer('a', {command: 'node', args: ['-e', 'x']}), null);
  assert.equal(liveServer('a', {url: 'http://127.0.0.1:9/mcp'}), null);
  assert.equal(
    liveServer('a', {url: 'https://mcp.linear.app/mcp', disabled: true}),
    null,
  );

  assert.match(
    liveServer('linear', {url: 'https://mcp.linear.app/mcp'}),
    /linear/,
  );

  assert.match(
    liveServer('gh', {command: 'npx', args: ['server-github']}),
    /npx/,
  );

  assert.ok(
    SERVICE_ENV.test('SLACK_BOT_TOKEN') && SERVICE_ENV.test('GITHUB_TOKEN'),
  );

  assert.ok(
    !SERVICE_ENV.test('ANTHROPIC_API_KEY') &&
      MODEL_ENV.test('ANTHROPIC_API_KEY'),
  );
});
