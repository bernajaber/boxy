import assert from 'node:assert/strict';
import {test} from 'node:test';

import type {CoreEvent} from '@n8n-werk/protocol';
import {APICallError, RetryError} from 'ai';
import {MockLanguageModelV4} from 'ai/test';

import {
  ModelCallError,
  turnErrorMessage,
} from '../../src/control/loop/errors.ts';
import {Session} from '../../src/index.ts';
import {tempSandbox} from '../helpers.ts';

/** An error with a Node-style code, like undici's and the socket's. */
const coded = (message: string, code: string, extra: object = {}) =>
  Object.assign(new Error(message), {code}, extra);

/** What the AI SDK makes of a fetch that failed with `cause`. */
const cannotConnect = (cause: Error) =>
  new APICallError({
    message: `Cannot connect to API: ${cause.message}`,
    cause,
    url: 'https://openrouter.ai/api/v1/chat/completions',
    requestBodyValues: {},
    isRetryable: true,
  });

test('a headers timeout says the provider never started answering, and how long it waited', () => {
  const err = new ModelCallError(
    cannotConnect(coded('Headers Timeout Error', 'UND_ERR_HEADERS_TIMEOUT')),
    {ms: 300_000, received: false, quietMs: 300_000},
  );

  assert.equal(
    turnErrorMessage(err),
    'Timed out: the model provider never started answering after 5m. (Headers Timeout Error [UND_ERR_HEADERS_TIMEOUT])',
  );
});

test('a body timeout mid-stream says the reply stopped', () => {
  const err = new ModelCallError(
    new TypeError('terminated', {
      cause: coded('Body Timeout Error', 'UND_ERR_BODY_TIMEOUT'),
    }),
    {ms: 412_000, received: true, quietMs: 300_000},
  );

  assert.match(
    turnErrorMessage(err),
    /^Timed out: the model provider stopped sending mid-answer after 6m 52s\./,
  );
});

test('a closed socket says the provider closed the connection, with where the reply was', () => {
  const err = new ModelCallError(
    new TypeError('terminated', {
      cause: coded('other side closed', 'UND_ERR_SOCKET'),
    }),
    {ms: 95_000, received: true, quietMs: 61_000},
  );

  assert.equal(
    turnErrorMessage(err),
    'The model provider closed the connection after 1m 35s; nothing had arrived for the last 1m 1s. (other side closed [UND_ERR_SOCKET])',
  );
});

test('a read ETIMEDOUT says the connection timed out rather than connecting', () => {
  const err = new ModelCallError(
    cannotConnect(coded('read ETIMEDOUT', 'ETIMEDOUT', {syscall: 'read'})),
    {ms: 70_000, received: false, quietMs: 70_000},
  );

  assert.equal(
    turnErrorMessage(err),
    'The connection to the model provider timed out after 1m 10s with no reply. (read ETIMEDOUT)',
  );
});

test('a connect ETIMEDOUT still says timed out connecting', () => {
  const err = new ModelCallError(
    cannotConnect(
      coded('connect ETIMEDOUT', 'ETIMEDOUT', {syscall: 'connect'}),
    ),
    {ms: 15_000, received: false, quietMs: 15_000},
  );

  assert.equal(
    turnErrorMessage(err),
    'Timed out connecting to the model provider after 15s with no reply. (connect ETIMEDOUT)',
  );
});

test("a host that can't be found names it", () => {
  const err = cannotConnect(
    coded('getaddrinfo ENOTFOUND openrouter.ai', 'ENOTFOUND', {
      hostname: 'openrouter.ai',
    }),
  );

  assert.match(
    turnErrorMessage(err),
    /^Couldn't reach the model provider \(openrouter\.ai\); check your network\./,
  );
});

test('a gateway timeout status says the provider timed out, with its own message and the retries', () => {
  const last = new APICallError({
    message: 'Gateway Timeout',
    url: 'https://example.com',
    requestBodyValues: {},
    statusCode: 504,
    data: {error: {message: 'Upstream request timed out'}},
  });

  const err = new ModelCallError(
    new RetryError({
      message: 'Failed after 3 attempts',
      reason: 'maxRetriesExceeded',
      errors: [last, last, last],
    }),
    {ms: 125_000, received: false, quietMs: 125_000},
  );

  assert.equal(
    turnErrorMessage(err),
    'The model provider timed out (504) after 2m 5s with no reply (tried 3 times). Upstream request timed out',
  );
});

test('errors that are not about the model call read as they are', () => {
  assert.equal(
    turnErrorMessage(new Error('Token budget spent')),
    'Token budget spent',
  );
});

test('a model call that fails reaches the turn with its cause and timing', async () => {
  const {sandbox} = tempSandbox();
  const events: CoreEvent[] = [];
  const session = new Session({
    model: new MockLanguageModelV4({
      doStream: async () => {
        throw new TypeError('fetch failed', {
          cause: coded('Headers Timeout Error', 'UND_ERR_HEADERS_TIMEOUT'),
        });
      },
    }),
    sandbox,
    onEvent: e => events.push(e),
  });

  await session.handle({type: 'session.message', text: 'go'});
  const done = events.find(e => e.type === 'turn.finished');

  assert.equal(done?.type === 'turn.finished' && done.status, 'failed');
  assert.match(
    done?.type === 'turn.finished' ? (done.error ?? '') : '',
    /^Timed out: the model provider never started answering after \d+s\. \(Headers Timeout Error \[UND_ERR_HEADERS_TIMEOUT\]\)$/,
  );
});
