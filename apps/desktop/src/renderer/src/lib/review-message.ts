/**
 * A code review as the message sent to the agent, and back again so the thread can show it as a review rather
 * than raw Markdown. The agent reads the text; the two functions must agree on its shape.
 */
export interface ReviewMessageComment {
  path: string;
  /** "line 38", "lines 3–5" or "removed line 6". */
  lines: string;
  /** The first line number in `lines`, for the code's line numbers. */
  startLine: number;
  code: string;
  text: string;
}

export interface ReviewMessage {
  summary: string;
  comments: ReviewMessageComment[];
}

const INTRO = 'I reviewed your changes';

/** The whole first line `formatReviewMessage` writes, so a typed message that starts alike stays a message. */
const INTRO_LINE =
  /^I reviewed your changes(?:\.| and left (?:a comment|\d+ comments)\. Please address (?:it|each one)\.)(?:\n\n|$)/;

export function formatReviewMessage({
  summary,
  comments,
}: ReviewMessage): string {
  const n = comments.length;
  const intro =
    n === 0
      ? `${INTRO}.`
      : `${INTRO} and left ${n === 1 ? 'a comment' : `${n} comments`}. Please address ${n === 1 ? 'it' : 'each one'}.`;

  const parts = comments.map(reviewSection);

  return [intro, summary.trim(), ...parts].filter(Boolean).join('\n\n');
}

/** A fence longer than any run of backticks starting a line of the code, so the code can't close it early. */
export function fenceFor(code: string): string {
  const runs = code.match(/^`{3,}/gm) ?? [];

  return '`'.repeat(Math.max(3, ...runs.map(r => r.length + 1)));
}

/** One comment's section; a thread's comments message (comments-message.ts) has the same for its diff comments. */
export function reviewSection(c: ReviewMessageComment): string {
  const fence = fenceFor(c.code);

  return `### ${c.path}, ${c.lines}\n${fence}\n${c.code}\n${fence}\n${c.text.trim()}`;
}

const SECTION =
  /^### (.+), ((?:removed )?lines? (\d+)(?:–\d+)?)\n(`{3,})\n([\s\S]*?)\n\4\n([\s\S]*)$/;

/** A section `reviewSection` wrote, or null when it isn't one. */
export function parseReviewSection(
  section: string,
): ReviewMessageComment | null {
  const m = SECTION.exec(section.trim());
  if (!m) return null;

  return {
    path: m[1]!,
    lines: m[2]!,
    startLine: Number(m[3]),
    code: m[5]!,
    text: m[6]!.trim(),
  };
}

/** Whether a section's code block is still open at its end, i.e. the code had a blank line then "### " in it. */
function fenceOpen(section: string): boolean {
  const lines = section.split('\n');
  const open = /^(`{3,})[^`]*$/.exec(lines[1] ?? '')?.[1];

  return open !== undefined && !lines.slice(2).includes(open);
}

/** What a message says before its "### " sections, and those, each with its code whole. */
export function splitSections(text: string): [string, string[]] {
  const [intro, ...chunks] = text.split(/\n\n(?=### )/);
  const sections: string[] = [];

  // Code with a blank line then "### " in it was split in two; put it back together.
  for (const chunk of chunks) {
    const last = sections.length - 1;
    if (last >= 0 && fenceOpen(sections[last]!))
      sections[last] += `\n\n${chunk}`;
    else sections.push(chunk);
  }

  return [intro!.replace(/^[^\n]*\n*/, '').trim(), sections];
}

/** The review a message holds, or null when it's an ordinary message. */
export function parseReviewMessage(text: string): ReviewMessage | null {
  if (!INTRO_LINE.test(text)) return null;
  const [before, sections] = splitSections(text);
  let summary = before;
  const comments: ReviewMessageComment[] = [];

  for (const section of sections) {
    const c = parseReviewSection(section);
    const last = comments.at(-1);
    if (c) comments.push(c);
    // The comment before it, or the summary, had a blank line then "### " in it.
    else if (last) last.text += `\n\n${section.trim()}`;
    else summary += `\n\n${section}`;
  }

  return {summary: summary.trim(), comments};
}
