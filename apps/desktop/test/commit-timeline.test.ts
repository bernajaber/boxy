/// <reference lib="dom" />
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {before, mock, test} from 'node:test';

import type {BranchLog, LogCommit} from '@n8n-werk/protocol/host-api/types';
import {type ComponentType, createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';

const CHANGES = join(
  import.meta.dirname,
  '../src/renderer/src/features/changes',
);

// The refresh button's module brings the whole sidebar with it, stylesheets included.
mock.module('@/features/sidebar', {exports: {SidebarAction: 'button'}});

// By path, since the tests are type-checked without JSX.
let CommitTimeline: ComponentType<Record<string, unknown>>;

before(async () => {
  ({CommitTimeline} = (await import(join(CHANGES, 'commit-timeline.tsx'))) as {
    CommitTimeline: typeof CommitTimeline;
  });
});

const commit = (
  hash: string,
  author: string,
  facts: Pick<LogCommit, 'onBase' | 'pushed'>,
  refs: string[] = [],
): LogCommit => ({
  hash,
  subject: `Commit ${hash}`,
  author,
  time: 1,
  refs,
  ...facts,
});

const log: BranchLog = {
  branch: 'feature',
  head: 'c4',
  base: 'origin/main',
  defaultBranch: 'main',
  ahead: 2,
  behind: 0,
  upstream: {ahead: 1, behind: 0},
  lines: null,
  files: [],
  commits: [
    commit('c4', 'ann', {onBase: false, pushed: false}, ['feature']),
    commit('c3', 'ben', {onBase: false, pushed: true}),
    commit('c2', 'ann', {onBase: true, pushed: true}, ['origin/main']),
    commit('c1', 'ben', {onBase: true, pushed: true}),
  ],
};

/** The sections as read: each title with its rows, and what each row is badged. */
function sections(shown: BranchLog, query = '') {
  const html = renderToStaticMarkup(
    createElement(CommitTimeline, {
      log: shown,
      query,
      showUnpushed: true,
      showOrigin: true,
    }),
  );

  return html
    .split('<section')
    .slice(1)
    .map(s => ({
      title: /class="truncate">([^<]+)</.exec(s)![1],
      rows: s
        .split('<li ')
        .slice(1)
        .map(row =>
          [
            /Commit (c\d)/.exec(row)![1],
            ...(row.includes('>HEAD<') ? ['HEAD'] : []),
            ...(row.includes('aria-label="Not pushed"') ? ['Not pushed'] : []),
          ].join(' '),
        ),
    }));
}

test('commits are grouped by whether the base has them, and only the unpushed one says so', () => {
  assert.deepEqual(sections(log), [
    {title: 'On this branch', rows: ['c4 HEAD Not pushed', 'c3']},
    {title: 'Already on origin/main', rows: ['c2', 'c1']},
  ]);
});

test('a search moves no commit to another group, and HEAD stays on its commit', () => {
  assert.deepEqual(sections(log, 'ben'), [
    {title: 'On this branch', rows: ['c3']},
    {title: 'Already on origin/main', rows: ['c1']},
  ]);
});

test('with nothing to compare with, the commits are one list', () => {
  assert.deepEqual(
    sections({...log, base: null}).map(s => s.title),
    ['Commits'],
  );
});
