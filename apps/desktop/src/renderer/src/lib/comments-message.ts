/**
 * A thread's comments as the one message sent to the agent: quotes and comments on anything in the thread (a reply,
 * a message, a tool's output, a card, a file) and the Changes page's comments on diff lines, with the user's note.
 * The thread shows the message as a card rather than raw Markdown by parsing it back; the two must agree on its shape.
 * Diff comments keep the section shape of a code review (review-message.ts).
 */
import {
  fenceFor,
  parseReviewSection,
  type ReviewMessageComment,
  reviewSection,
  splitSections,
} from './review-message';

/** A quote of something in the thread, with what the user said about it. */
export interface CommentsQuote {
  /** What the agent reads after "### ", e.g. "On your reply"; `describeQuote` makes it. */
  heading: string;
  /** The selected prose; empty when it's code. */
  quote: string;
  /** The selected code, sent as a fenced block. */
  code?: {text: string; lang?: string};
  comment: string;
}

export type CommentsEntry =
  | ({kind: 'quote'} & CommentsQuote)
  | ({kind: 'diff'} & ReviewMessageComment);

export interface CommentsMessage {
  /** What the user typed to go with them, for all of them. */
  note: string;
  items: CommentsEntry[];
}

/** Where a quote came from, which is all its label and heading are made from. */
export type QuoteWhere =
  | {
      kind: 'reply';
      /** In a bot's conversation, whose reply it is. */
      bot?: string;
    }
  | {kind: 'message'}
  | {kind: 'bot'; from: string}
  | {kind: 'tool'; subject: string; what: 'output' | 'result' | 'command'}
  | {kind: 'view'; title: string}
  | {kind: 'file'; path: string; startLine: number; endLine: number};

const lineSpan = (a: number, b: number) =>
  a === b ? `line ${a}` : `lines ${a}–${b}`;

/** The end of a long path, for a label; the heading keeps it whole. */
const shortPath = (path: string) => {
  const parts = path.split('/');

  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path;
};

/** A quote's label, for the user (backticks show as code), and its heading, for the agent. */
export function describeQuote(where: QuoteWhere): {
  label: string;
  heading: string;
} {
  switch (where.kind) {
    case 'reply':
      return {
        label: `${where.bot ?? 'Agent'}’s reply`,
        heading: 'On your reply',
      };
    case 'message':
      return {label: 'Your message', heading: 'On my message'};
    case 'bot':
      return {
        label: `${where.from}’s message`,
        heading: `On ${where.from}’s message`,
      };
    case 'tool':
      return {
        label: `\`${where.subject}\` ${where.what}`,
        heading: `On the \`${where.subject}\` ${where.what}`,
      };
    case 'view':
      return {
        label: `Card · ${where.title}`,
        heading: `On the card ${where.title}`,
      };

    case 'file': {
      const lines = lineSpan(where.startLine, where.endLine);

      return {
        label: `\`${shortPath(where.path)}\` · ${lines}`,
        heading: `On \`${where.path}\`, ${lines}`,
      };
    }
  }
}

const FILE_HEADING = /^On `(.+)`, lines? (\d+)(?:–(\d+))?$/;

/**
 * A sent quote's label, worked back from its heading, so a sent message reads like the tray did; and for a file, where
 * its lines are, for their numbers. `replyLabel` is whose replies they are, e.g. "Juno’s reply" in a bot's conversation.
 */
export function quoteLabel(
  heading: string,
  replyLabel = 'Agent’s reply',
): {label: string; path?: string; startLine?: number} {
  if (heading === 'On your reply') return {label: replyLabel};
  if (heading === 'On my message') return {label: 'Your message'};
  const file = FILE_HEADING.exec(heading);

  if (file) {
    const a = Number(file[2]);

    return {
      label: describeQuote({
        kind: 'file',
        path: file[1]!,
        startLine: a,
        endLine: file[3] ? Number(file[3]) : a,
      }).label,
      path: file[1]!,
      startLine: a,
    };
  }

  const tool = /^On the (`.+` (?:output|result|command))$/.exec(heading);
  if (tool) return {label: tool[1]!};
  const card = /^On the card (.+)$/.exec(heading);
  if (card) return {label: `Card · ${card[1]}`};
  const bot = /^On (.+['’]s message)$/.exec(heading);
  if (bot) return {label: bot[1]!};

  return {label: heading.replace(/^On /, '')};
}

const quoted = (text: string) =>
  text
    .trim()
    .split('\n')
    .map(l => (l.trim() ? `> ${l}` : '>'))
    .join('\n');

function quoteSection(q: CommentsQuote): string {
  const comment = q.comment.trim();

  if (q.code) {
    const code = q.code.text.replace(/\n+$/, '');
    const fence = fenceFor(code);

    return [
      `### ${q.heading}`,
      `${fence}${q.code.lang ?? ''}\n${code}\n${fence}`,
      comment,
    ]
      .filter(Boolean)
      .join('\n');
  }

  // A blank line ends the quote: a line straight after it would be read as more of the quote.
  return [`### ${q.heading}\n${quoted(q.quote)}`, comment]
    .filter(Boolean)
    .join('\n\n');
}

/** The whole first line `formatCommentsMessage` writes, so a typed message that starts alike stays a message. */
const INTRO =
  /^I left (?:a comment|\d+ comments) on this thread\. Please address (?:it|each one)\.(?:\n\n|$)/;

export function formatCommentsMessage({note, items}: CommentsMessage): string {
  const n = items.length;
  const intro =
    n === 1
      ? 'I left a comment on this thread. Please address it.'
      : `I left ${n} comments on this thread. Please address each one.`;

  const parts = items.map(i =>
    i.kind === 'diff' ? reviewSection(i) : quoteSection(i),
  );

  return [intro, note.trim(), ...parts].filter(Boolean).join('\n\n');
}

function parseQuote(section: string): CommentsQuote {
  const lines = section.split('\n');
  const heading = lines.shift()!.slice(4);
  const fence = /^(`{3,})(.*)$/.exec(lines[0] ?? '');

  if (fence) {
    lines.shift();
    const end = lines.indexOf(fence[1]!);
    const code = lines.splice(0, end === -1 ? lines.length : end).join('\n');
    lines.shift();

    return {
      heading,
      quote: '',
      code: {text: code, ...(fence[2] ? {lang: fence[2]} : {})},
      comment: lines.join('\n').trim(),
    };
  }

  const quote: string[] = [];
  while (lines[0]?.startsWith('>'))
    quote.push(lines.shift()!.replace(/^> ?/, ''));

  return {heading, quote: quote.join('\n'), comment: lines.join('\n').trim()};
}

/** The comments a message holds, or null when it's an ordinary message. */
export function parseCommentsMessage(text: string): CommentsMessage | null {
  if (!INTRO.test(text)) return null;
  const [before, sections] = splitSections(text);
  let note = before;
  const items: CommentsEntry[] = [];

  for (const section of sections) {
    const diff = section.startsWith('### On ')
      ? null
      : parseReviewSection(section);

    if (diff) items.push({kind: 'diff', ...diff});
    else if (section.startsWith('### On '))
      items.push({kind: 'quote', ...parseQuote(section.trim())});
    else {
      // A comment, or the note, that itself had a blank line then "### " in it: it's still what came before.
      const prev = items.at(-1);
      if (!prev) note += `\n\n${section.trim()}`;
      else if (prev.kind === 'diff') prev.text += `\n\n${section.trim()}`;
      else prev.comment += `\n\n${section.trim()}`;
    }
  }

  return {note: note.trim(), items};
}
