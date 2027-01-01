import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  type AppActionFacts,
  type AppActionId,
  appActions,
  whyNot,
} from '../src/renderer/src/app/app-actions';

const THREAD = {
  startedBy: undefined,
  archivedAt: null,
  privateTo: undefined,
} as NonNullable<AppActionFacts['thread']>;

/** A thread of a git workspace, with two tabs open and another thread waiting: every action can run. */
const IN_THREAD: AppActionFacts = {
  hasWorkspaces: true,
  hasProject: true,
  git: true,
  thread: THREAD,
  inBotChat: false,
  inBotWorkspace: false,
  covered: false,
  onOverview: false,
  hasNeedyThread: true,
  canNewWorktree: true,
  canManageWorktrees: true,
  hasTerminals: true,
  showsTabs: true,
  tabCount: 2,
  isMobile: false,
};

const IDS: Record<AppActionId, true> = {
  'new-thread': true,
  'new-sub-thread': true,
  'archive-thread': true,
  'next-needy': true,
  'new-worktree': true,
  'manage-worktrees': true,
  'next-tab': true,
  'prev-tab': true,
  'toggle-terminal': true,
  'split-right': true,
  'split-down': true,
};

const ids = Object.keys(IDS) as AppActionId[];

/** Settings in front of the thread: its tabs are off screen, and so is the sidebar the worktree dialogs belong to. */
const IN_SETTINGS: AppActionFacts = {
  ...IN_THREAD,
  covered: true,
  showsTabs: false,
  canNewWorktree: false,
  canManageWorktrees: false,
};

const ON_OVERVIEW: AppActionFacts = {
  ...IN_THREAD,
  thread: undefined,
  onOverview: true,
  showsTabs: false,
  tabCount: 0,
};

describe('whyNot', () => {
  it('lets every action run in an ordinary thread', () => {
    for (const id of ids) assert.equal(whyNot(id, IN_THREAD), null, id);
  });

  it('opens a terminal from Settings, but not where no thread is open', () => {
    assert.equal(whyNot('toggle-terminal', IN_SETTINGS), null);
    assert.equal(
      whyNot('toggle-terminal', ON_OVERVIEW),
      'Open a thread first.',
    );

    // Settings over the Overview: leaving Settings wouldn't show a terminal either.
    assert.equal(
      whyNot('toggle-terminal', {...ON_OVERVIEW, covered: true}),
      'Open a thread first.',
    );
  });

  it("doesn't call a git repository none because its sidebar is off screen", () => {
    assert.equal(
      whyNot('new-worktree', IN_SETTINGS),
      'Go back to the workspace first.',
    );

    assert.equal(
      whyNot('new-worktree', {
        ...IN_THREAD,
        git: false,
        canNewWorktree: false,
      }),
      "This workspace isn't a git repository.",
    );
  });

  it("doesn't promise worktrees where the sidebar shows something else, as beside Context", () => {
    const beside = {...IN_THREAD, canNewWorktree: false};
    assert.equal(
      whyNot('new-worktree', beside),
      'Not available from this page.',
    );

    assert.equal(
      whyNot('new-worktree', {...beside, isMobile: true}),
      'Worktrees need a wider window.',
    );
  });

  it('says what stops a thread from taking a sub-thread', () => {
    const why = (over: Partial<AppActionFacts>) =>
      whyNot('new-sub-thread', {...IN_THREAD, ...over});

    assert.equal(why({thread: undefined}), 'Open a thread first.');
    assert.equal(
      why({thread: {...THREAD, archivedAt: 1}}),
      'This thread is archived.',
    );

    assert.equal(why({inBotChat: true}), "Not in a bot's conversation.");
  });

  it("tells a bot's conversation from another thread in the bot's folder", () => {
    const other = {...IN_THREAD, inBotWorkspace: true};
    assert.equal(whyNot('new-sub-thread', other), null);
    assert.equal(
      whyNot('archive-thread', other),
      "A bot's threads can't be archived.",
    );
  });

  it('needs a second tab to step to, and a desktop to split on', () => {
    assert.equal(
      whyNot('next-tab', {...IN_THREAD, tabCount: 1}),
      'Only one tab is open.',
    );

    // A thread is open behind Settings, so it isn't a thread that's missing.
    assert.equal(
      whyNot('next-tab', IN_SETTINGS),
      'Go back to the workspace first.',
    );

    // A bot's conversation shows no tabs until something opens beside it.
    assert.equal(
      whyNot('next-tab', {
        ...IN_THREAD,
        inBotChat: true,
        inBotWorkspace: true,
        showsTabs: false,
      }),
      'Only one tab is open.',
    );

    assert.equal(
      whyNot('split-right', {...IN_THREAD, isMobile: true}),
      'Open a thread on desktop to split panes.',
    );
  });
});

describe('appActions', () => {
  const recorder = (facts: () => AppActionFacts) => {
    const ran: AppActionId[] = [];

    const runs = Object.fromEntries(
      ids.map(id => [id, () => ran.push(id)]),
    ) as unknown as Record<AppActionId, () => void>;

    return {ran, actions: appActions(facts, runs)};
  };

  it('runs an action only when it says it can', () => {
    for (const facts of [IN_THREAD, IN_SETTINGS, ON_OVERVIEW]) {
      const {ran, actions} = recorder(() => facts);
      for (const id of ids) actions[id].run();

      assert.deepEqual(
        ran,
        ids.filter(id => actions[id].unavailable() === null),
      );
    }
  });

  it("says when an action it let run didn't go ahead", () => {
    const actions = appActions(() => IN_THREAD, {
      ...(Object.fromEntries(ids.map(id => [id, () => {}])) as Record<
        AppActionId,
        () => void
      >),
      // As when Settings has unsaved changes and asks first.
      'toggle-terminal': () => false,
    });

    assert.equal(actions['toggle-terminal'].run(), false);
    assert.equal(actions['new-thread'].run(), true);
  });

  it('answers for now, not for when it was made', () => {
    let facts = IN_SETTINGS;
    const {ran, actions} = recorder(() => facts);
    actions['new-worktree'].run();
    assert.deepEqual(ran, []);
    facts = IN_THREAD;
    actions['new-worktree'].run();
    assert.deepEqual(ran, ['new-worktree']);
  });
});
