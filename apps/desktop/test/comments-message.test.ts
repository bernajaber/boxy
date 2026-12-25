import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  type CommentsMessage,
  describeQuote,
  formatCommentsMessage,
  parseCommentsMessage,
  quoteLabel,
} from '../src/renderer/src/lib/comments-message';
import {
  formatReviewMessage,
  parseReviewMessage,
} from '../src/renderer/src/lib/review-message';

const roundTrip = (message: CommentsMessage) =>
  parseCommentsMessage(formatCommentsMessage(message));

describe('formatCommentsMessage', () => {
  it('says "a comment" for one, and quotes prose with the comment after a blank line', () => {
    const text = formatCommentsMessage({
      note: '',
      items: [
        {
          kind: 'quote',
          heading: 'On your reply',
          quote: 'It retries\nforever.',
          comment: 'Cap it at three.',
        },
      ],
    });

    assert.equal(
      text,
      'I left a comment on this thread. Please address it.\n\n### On your reply\n> It retries\n> forever.\n\nCap it at three.',
    );
  });

  it('says how many for several, with the note before them', () => {
    const text = formatCommentsMessage({
      note: 'Mostly good.',
      items: [
        {kind: 'quote', heading: 'On my message', quote: 'a', comment: ''},
        {kind: 'quote', heading: 'On my message', quote: 'b', comment: ''},
      ],
    });

    assert.match(
      text,
      /^I left 2 comments on this thread\. Please address each one\.\n\nMostly good\.\n\n### On my message\n> a\n\n### On my message\n> b$/,
    );
  });
});

describe('parseCommentsMessage', () => {
  it('reads back quotes, code with its language, and diff comments, in order', () => {
    const message: CommentsMessage = {
      note: 'Please tidy these up.\n\nThanks.',
      items: [
        {
          kind: 'quote',
          heading: 'On your reply',
          quote: 'First line\n\nSecond paragraph',
          comment: 'Why?',
        },
        {
          kind: 'quote',
          heading: 'On `src/a.ts`, lines 3–4',
          quote: '',
          code: {text: 'const a = 1;\nconst b = 2;', lang: 'ts'},
          comment: 'Merge these.',
        },
        {
          kind: 'diff',
          path: 'src/b.ts',
          lines: 'lines 10–12',
          startLine: 10,
          code: 'x\ny\nz',
          text: 'Rename.',
        },
        {
          kind: 'quote',
          heading: 'On the `pnpm test` output',
          quote: '1 failing',
          comment: '',
        },
      ],
    };

    assert.deepEqual(roundTrip(message), message);
  });

  it('keeps code that has backtick fences or blank-line headings in it whole', () => {
    const code = '# Title\n\n### Sub\n```js\nx\n```';
    const message: CommentsMessage = {
      note: '',
      items: [
        {
          kind: 'quote',
          heading: 'On `README.md`, line 1',
          quote: '',
          code: {text: code, lang: 'md'},
          comment: 'Too long.',
        },
        {
          kind: 'diff',
          path: 'README.md',
          lines: 'lines 1–9',
          startLine: 1,
          code: `${code}\n\n### More\ny`,
          text: 'Reword.',
        },
        {kind: 'quote', heading: 'On my message', quote: 'hi', comment: 'x'},
      ],
    };

    assert.deepEqual(roundTrip(message), message);
  });

  it('keeps a heading in the note', () => {
    for (const note of [
      'Two things.\n\n### Naming\nRename foo.',
      '### Naming\nRename foo.',
    ]) {
      const message: CommentsMessage = {
        note,
        items: [
          {kind: 'quote', heading: 'On my message', quote: 'hi', comment: 'x'},
        ],
      };

      assert.deepEqual(roundTrip(message), message);
    }
  });

  it('is null for ordinary messages and for code reviews', () => {
    assert.equal(parseCommentsMessage('Fix the build'), null);
    assert.equal(
      parseCommentsMessage(
        'I left 2 comments on this thread. Please take a look.',
      ),
      null,
    );

    assert.equal(
      parseCommentsMessage(formatReviewMessage({summary: 'ok', comments: []})),
      null,
    );
  });
});

describe('old review messages', () => {
  it('still parse as they did', () => {
    const review = {
      summary: 'Looks good.',
      comments: [
        {
          path: 'src/a.ts',
          lines: 'lines 3–5',
          startLine: 3,
          code: 'a\nb\nc',
          text: 'Extract this.',
        },
        {
          path: 'src/c.ts',
          lines: 'removed line 6',
          startLine: 6,
          code: 'gone',
          text: 'Keep it.',
        },
      ],
    };

    const text = formatReviewMessage(review);
    assert.match(text, /^I reviewed your changes and left 2 comments\./);
    assert.deepEqual(parseReviewMessage(text), review);
  });
});

describe('parseReviewMessage', () => {
  const comment = {
    path: 'README.md',
    lines: 'lines 1–5',
    startLine: 1,
    code: 'x\n```\nnpm i\n```\n\n### y',
    text: 'Two things.\n\n### First\nReword.',
  };

  it('reads back code with fences and headings in it, and headings in the summary and the comments', () => {
    const summary = 'Two things.\n\n### Naming\nRename foo.\n\n### Tests\nAdd.';

    for (const review of [
      {summary, comments: []},
      {summary, comments: [comment]},
      {summary: '', comments: [comment, {...comment, text: 'Again.'}]},
      {summary: 'See:\n\n### Inline\n```foo``` is bar.', comments: [comment]},
    ])
      assert.deepEqual(parseReviewMessage(formatReviewMessage(review)), review);
  });

  it('is null for a typed message that starts like a review', () => {
    for (const text of [
      'I reviewed your changes and they break login. Please revert auth.ts.',
      'I reviewed your changes',
      'I reviewed your changes. They break login.',
      'I reviewed your changes and left 2 comments on the PR.',
    ])
      assert.equal(parseReviewMessage(text), null, text);
  });

  it('still reads a comment sent with the fence older versions wrote', () => {
    assert.deepEqual(
      parseReviewMessage(
        'I reviewed your changes and left a comment. Please address it.\n\n### a.ts, line 3\n```\nx\n```\nRename.',
      ),
      {
        summary: '',
        comments: [
          {
            path: 'a.ts',
            lines: 'line 3',
            startLine: 3,
            code: 'x',
            text: 'Rename.',
          },
        ],
      },
    );
  });
});

describe('labels', () => {
  it('work back from every heading to the label the tray showed', () => {
    const cases = [
      {kind: 'reply'},
      {kind: 'message'},
      {kind: 'bot', from: 'Juno'},
      {kind: 'tool', subject: 'pnpm test', what: 'output'},
      {kind: 'view', title: 'Tool providers'},
      {kind: 'file', path: 'src/a.ts', startLine: 2, endLine: 9},
      {kind: 'file', path: 'apps/x/src/deep/b.ts', startLine: 4, endLine: 4},
    ] as const;

    for (const where of cases) {
      const {label, heading} = describeQuote(where);
      assert.equal(quoteLabel(heading).label, label, heading);
    }

    assert.equal(
      describeQuote({kind: 'reply', bot: 'Juno'}).label,
      'Juno’s reply',
    );

    assert.equal(
      describeQuote({
        kind: 'file',
        path: 'apps/x/src/deep/b.ts',
        startLine: 4,
        endLine: 4,
      }).label,
      '`…/deep/b.ts` · line 4',
    );

    assert.deepEqual(quoteLabel('On `src/a.ts`, lines 2–9'), {
      label: '`src/a.ts` · lines 2–9',
      path: 'src/a.ts',
      startLine: 2,
    });
  });
});
