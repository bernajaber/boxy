import assert from 'node:assert/strict';
import {test} from 'node:test';

import {
  createInterviewFlow,
  shouldPromptInterview,
} from '../src/renderer/src/features/feedback/interview-flow.ts';

function setup() {
  const events: {event: string; properties: unknown; id: string}[] = [];
  const flow = createInterviewFlow((event, properties, id) =>
    events.push({event: event.replace('user_interview_', ''), properties, id}),
  );

  return {
    flow,
    events,
    names: () => events.map(e => e.event),
    ids: () => new Set(events.map(e => e.id)).size,
  };
}

test('signing up from the notice is one funnel under one ID', () => {
  const {flow, events, names, ids} = setup();
  flow.promptShown();
  flow.formOpened('prompt');
  flow.promptDismissed('closed'); // The notice goes as the form opens.
  const attempt = flow.submitting();
  attempt.completed();
  flow.formClosed();

  assert.deepEqual(names(), ['prompt_shown', 'form_opened', 'form_completed']);
  assert.deepEqual(events.at(-1)?.properties, {source: 'prompt'});
  assert.equal(ids(), 1);
});

test('No thanks counts once, apart from closing the notice', () => {
  const {flow, events, names} = setup();
  flow.promptShown();
  flow.promptDismissed('no_thanks');
  flow.promptDismissed('closed');

  assert.deepEqual(names(), ['prompt_shown', 'prompt_dismissed']);
  assert.deepEqual(events[1]?.properties, {how: 'no_thanks'});
});

test('leaving the form is abandoning it, and the next try has its own ID', () => {
  const {flow, events, names, ids} = setup();
  flow.formOpened('feedback');
  const attempt = flow.submitting();
  attempt.failed();
  flow.formClosed();
  flow.formClosed();
  flow.formOpened('feedback');

  assert.deepEqual(names(), ['form_opened', 'form_abandoned', 'form_opened']);
  assert.deepEqual(events[1]?.properties, {
    source: 'feedback',
    submit_failed: true,
  });

  assert.equal(ids(), 2);
});

test('closing while the sign-up is being sent waits for its result', () => {
  const sent = setup();
  sent.flow.formOpened('feedback');
  const sentAttempt = sent.flow.submitting();
  sent.flow.formClosed();
  sentAttempt.completed();
  assert.deepEqual(sent.names(), ['form_opened', 'form_completed']);

  const failed = setup();
  failed.flow.formOpened('feedback');
  const failedAttempt = failed.flow.submitting();
  failed.flow.formClosed();
  failedAttempt.failed();
  assert.deepEqual(failed.names(), ['form_opened', 'form_abandoned']);
});

test('a result counts for the pass that sent it, not the form opened since', () => {
  const {flow, events} = setup();
  flow.formOpened('feedback');
  const first = flow.submitting();
  flow.formClosed();
  flow.formOpened('feedback');
  first.failed();
  flow.submitting().completed();

  const [firstId, secondId] = [events[0]?.id, events[1]?.id];
  assert.notEqual(firstId, secondId);
  assert.deepEqual(
    events.map(e => [e.event, e.id]),
    [
      ['form_opened', firstId],
      ['form_opened', secondId],
      ['form_abandoned', firstId],
      ['form_completed', secondId],
    ],
  );
});

test("signing up another way isn't dismissing the notice", () => {
  const {flow, names} = setup();
  flow.promptShown();
  flow.formOpened('feedback');
  flow.submitting().completed();
  flow.promptDismissed('closed'); // The notice goes once they've signed up.

  assert.deepEqual(names(), ['prompt_shown', 'form_opened', 'form_completed']);
});

test('shouldPromptInterview stays off when interview webhook is not configured', () => {
  assert.equal(
    shouldPromptInterview({
      enabled: false,
      ready: true,
      wasOnboarding: false,
      asked: false,
    }),
    false,
  );

  assert.equal(
    shouldPromptInterview({
      enabled: true,
      ready: true,
      wasOnboarding: false,
      asked: false,
    }),
    true,
  );

  assert.equal(
    shouldPromptInterview({
      enabled: true,
      ready: false,
      wasOnboarding: false,
      asked: false,
    }),
    false,
  );

  assert.equal(
    shouldPromptInterview({
      enabled: true,
      ready: true,
      wasOnboarding: true,
      asked: false,
    }),
    false,
  );

  assert.equal(
    shouldPromptInterview({
      enabled: true,
      ready: true,
      wasOnboarding: false,
      asked: true,
    }),
    false,
  );
});
