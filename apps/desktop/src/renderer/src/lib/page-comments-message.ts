interface PageCommentItem {
  n: number;
  where: string;
  text: string;
  madeOnVersion?: number;
  replyCount?: number;
}

export interface PageCommentsMessage {
  title: string;
  version: number;
  pageLabel?: string;
  file?: string;
  items: PageCommentItem[];
}

const FOOTER =
  'Answer each with reply_to_comment (its # number). If the page must change, show a new version with show_page and say so in the reply.';

const HEADER_RE =
  /^(?:A comment|\d+ comments) on the page "(.+)" \(v(\d+)(?:, page "(.+?)")?(?:, file `([^`]+)`)?\):$/;

const ITEM_HEAD_RE =
  /^#(\d+) on (.+?)(?:, made on v(\d+))?(?: \(reply in a thread of (\d+) messages\))?$/;

/**
 * Parses a page-comment prompt produced by `commentsMessage()` so the transcript can render it as a structured card
 * instead of raw selectors and agent instructions. Returns null for any normal user message.
 */
export function parsePageCommentsMessage(
  text: string,
): PageCommentsMessage | null {
  const trimmed = text.trim();
  if (!trimmed.endsWith(FOOTER)) return null;

  const firstBreak = trimmed.indexOf('\n\n');
  if (firstBreak < 0) return null;

  const headerMatch = HEADER_RE.exec(trimmed.slice(0, firstBreak));
  if (!headerMatch) return null;

  const bodyEnd = trimmed.length - FOOTER.length;
  const body = trimmed.slice(firstBreak + 2, bodyEnd).trim();
  if (!body) return null;

  const rawBlocks = body.split(/\n\n(?=#\d+ on )/);
  const items: PageCommentItem[] = [];

  for (const block of rawBlocks) {
    const nl = block.indexOf('\n');
    if (nl < 0) return null;

    const headMatch = ITEM_HEAD_RE.exec(block.slice(0, nl));
    if (!headMatch) return null;

    const quoteLines = block.slice(nl + 1).split('\n');
    if (!quoteLines.every(line => line.startsWith('>'))) return null;

    const commentText = quoteLines
      .map(line => (line.startsWith('> ') ? line.slice(2) : line.slice(1)))
      .join('\n')
      .trim();

    items.push({
      n: Number(headMatch[1]),
      where: headMatch[2] ?? '',
      text: commentText,
      ...(headMatch[3] ? {madeOnVersion: Number(headMatch[3])} : {}),
      ...(headMatch[4] ? {replyCount: Number(headMatch[4])} : {}),
    });
  }

  if (items.length === 0) return null;

  return {
    title: headerMatch[1] ?? '',
    version: Number(headerMatch[2]),
    ...(headerMatch[3] ? {pageLabel: headerMatch[3]} : {}),
    ...(headerMatch[4] ? {file: headerMatch[4]} : {}),
    items,
  };
}
