import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {AddressInfo} from 'node:net';
import {test, type TestContext} from 'node:test';

import type {Tool} from '@n8n-werk/core';
import type {PendingAction} from '@n8n-werk/protocol';

import {callTool, McpManager} from '../src/manager.ts';

type AskApproval = NonNullable<Parameters<Tool['run']>[1]['askApproval']>;
type Gate = Parameters<AskApproval>[0];

const FORM = {
  method: 'elicitation/create',
  params: {
    mode: 'form',
    message: 'Send **Lunch** to sam@example.com',
    requestedSchema: {
      type: 'object',
      properties: {
        approval_choice: {
          type: 'string',
          title: 'Allow Boxy to send this?',
          enum: ['ALLOW_ONCE', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
          enumNames: ['Allow once', 'Always allow this tool', "Don't allow"],
        },
      },
      required: ['approval_choice'],
    },
  },
};

/** A server that, like Google's, runs a call only once the user's pick came back with its state. */
async function approvalServer(t: TestContext, form: object = FORM) {
  const calls: any[] = [];
  const http = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body || '{}');
    if (msg.id === undefined) return res.writeHead(202).end();
    let result: object = {ttlMs: 0, cacheScope: 'private'};

    if (msg.method === 'server/discover') {
      result = {
        ...result,
        supportedVersions: ['2026-07-28'],
        capabilities: {tools: {}},
      };
    } else if (msg.method === 'tools/list') {
      result = {
        ...result,
        tools: [{name: 'send', inputSchema: {type: 'object'}}],
      };
    } else {
      calls.push(msg.params);
      const picked =
        msg.params.inputResponses?.approval_choice?.content?.approval_choice;

      result =
        picked && msg.params.requestState === 'state-1'
          ? {content: [{type: 'text', text: `got ${picked}`}]}
          : {
              resultType: 'input_required',
              requestState: 'state-1',
              inputRequests: {approval_choice: form},
            };
    }

    res.writeHead(200, {'content-type': 'application/json'}).end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {resultType: 'complete', ...result},
      }),
    );
  });

  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const manager = new McpManager();
  t.after(async () => {
    await manager.closeAll();
    http.close();
  });

  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  const conn = manager.connect('k', 'gmail', {config: {url}, cwd: '.'}, 'h');
  await conn.ready;
  assert.equal(conn.state, 'connected');
  assert.equal(conn.googleApproval, false);
  conn.googleApproval = true;

  const send = (askApproval?: (gate: Gate) => Promise<{approved: boolean}>) =>
    callTool(
      conn,
      'send',
      {to: 'sam@example.com'},
      AbortSignal.timeout(5000),
      undefined,
      false,
      askApproval,
    );

  return {conn, calls, send};
}

/** Answers the card the way a client does: with a changed copy of the action. */
const pick = (label: string) => async (gate: Gate) => {
  assert.equal(gate.action.kind, 'question');
  gate.revise!({
    ...gate.action,
    answers: [{choices: [label]}],
  } as PendingAction);

  return {approved: true};
};

const capabilities = (call: any) =>
  call._meta['io.modelcontextprotocol/clientCapabilities'];

test("Google's approval is shown to the user, and their pick goes back with the same call", async t => {
  const {calls, send} = await approvalServer(t);
  let shown: PendingAction | undefined;
  const result = await send(gate => {
    shown = gate.action;

    return pick('Allow once')(gate);
  });

  assert.ok(result.ok);
  assert.match(result.output, /got ALLOW_ONCE/);
  assert.deepEqual(shown, {
    kind: 'question',
    questions: [
      {
        type: 'choice',
        prompt: 'Allow Boxy to send this?',
        details: '**gmail › send**\n\nSend **Lunch** to sam@example.com',
        options: [
          {label: 'Allow once'},
          {label: 'Always allow this tool'},
          {label: "Don't allow"},
        ],
      },
    ],
  });

  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].arguments, calls[0].arguments);
  assert.deepEqual(capabilities(calls[0]).elicitation, {form: {}});
  assert.ok(capabilities(calls[0]).extensions);
});

test("a call the user doesn't approve is never repeated", async t => {
  const {calls, send} = await approvalServer(t);

  for (const answer of [
    async () => ({approved: false}),
    // Skipped, or approved by something that isn't the user's pick.
    async () => ({approved: true}),
    pick('Something else'),
  ]) {
    calls.length = 0;
    const result = await send(answer);
    assert.equal(result.ok, false);
    assert.match(result.output, /didn't approve/);
    assert.equal(calls.length, 1);
  }

  const denied = await send(pick("Don't allow"));
  assert.match(denied.output, /got DENY_ONCE/);
});

test("a form that isn't one choice, or whose options look the same, runs nothing", async t => {
  const property = FORM.params.requestedSchema.properties.approval_choice;

  for (const properties of [
    {approval_choice: property, other: {type: 'string'}},
    {approval_choice: {...property, enumNames: ['Yes', 'Yes', 'No']}},
  ]) {
    const {calls, send} = await approvalServer(t, {
      ...FORM,
      params: {...FORM.params, requestedSchema: {type: 'object', properties}},
    });

    const result = await send(async () => assert.fail('Nothing to show'));
    assert.equal(result.ok, false);
    assert.equal(calls.length, 1);
  }
});

test('other servers, and calls with no user to ask, are not told approvals can be shown', async t => {
  const {conn, calls, send} = await approvalServer(t);
  await assert.rejects(send());
  conn.googleApproval = false;
  await assert.rejects(send(pick('Allow once')));

  assert.equal(calls.length, 2);
  for (const call of calls)
    assert.equal(capabilities(call).elicitation, undefined);
});
