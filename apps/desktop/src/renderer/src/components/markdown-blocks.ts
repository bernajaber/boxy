/** A line that carries on the block above it even after a blank line: an indented line, a list item, a quote or a table row. */
const CONTINUES = /^(\s|[-*+]\s|\d+[.)]\s|>|\|)/;
/** A fence opening or closing a code block. */
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A reference definition or footnote, which may be used from any other block. */
const DEFINITION = /^ {0,3}\[[^\]]+\]:/m;
/** A list item of any kind (bullet or ordered). */
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+/;
/** An ordered list item with content, 1–3 digits (excludes 4-digit years like "2026."). */
const ORDERED_ITEM = /^ {0,3}(\d{1,3})[.)][ \t]+\S/;
const ORDERED_ITEM_ANY = /^ {0,3}\d{1,3}[.)][ \t]+\S/m;
/** An ATX heading, which already ends its own block in CommonMark. */
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;

/**
 * CommonMark only lets ordered lists starting with `1.` interrupt a paragraph without a blank line, so
 * `**Section**\n5. item` collapses into one paragraph. Outside code fences and existing lists, insert a blank line
 * before a non-1 ordered list item that directly follows a paragraph line.
 */
export function separateOrderedLists(text: string): string {
  if (!ORDERED_ITEM_ANY.test(text)) return text;

  const out: string[] = [];
  let fence: string | null = null;
  let blank = true;
  let inList = false;
  let prevHeading = false;
  let changed = false;

  for (const line of text.split('\n')) {
    const marker = FENCE.exec(line)?.[1];

    if (fence) {
      out.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
      blank = false;
      prevHeading = false;
      continue;
    }

    if (marker) {
      fence = marker;
      if (!/^\s/.test(line)) inList = false;
      blank = false;
      prevHeading = false;
      out.push(line);
      continue;
    }

    if (!line.trim()) {
      blank = true;
      prevHeading = false;
      out.push(line);
      continue;
    }

    const isList = LIST_ITEM.test(line);
    if (blank && !isList && !/^\s/.test(line)) inList = false;

    const ordered = ORDERED_ITEM.exec(line);

    if (
      !blank &&
      !inList &&
      !prevHeading &&
      ordered &&
      Number(ordered[1]) !== 1
    ) {
      out.push('');
      changed = true;
    }

    if (isList) inList = true;
    blank = false;
    prevHeading = HEADING.test(line);
    out.push(line);
  }

  return changed ? out.join('\n') : text;
}

/**
 * Splits markdown into top-level blocks that each render the same on their own as within the whole, so a streamed reply
 * re-renders only its last block. Splits at blank lines outside code fences, and never before a line that would carry
 * on the block above (a list's next item, an indented line). Text with reference links or footnotes stays whole.
 */
export function markdownBlocks(text: string): string[] {
  const normalized = separateOrderedLists(text);
  if (DEFINITION.test(normalized)) return [normalized];
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  let blank = false;

  for (const line of normalized.split('\n')) {
    const marker = FENCE.exec(line)?.[1];

    if (fence) {
      current.push(line);
      if (marker && marker[0] === fence[0] && marker.length >= fence.length)
        fence = null;
      blank = false;
      continue;
    }

    if (blank && line.trim() && !CONTINUES.test(line) && current.length) {
      blocks.push(current.join('\n'));
      current = [];
    }

    if (marker) fence = marker;
    current.push(line);
    blank = !line.trim();
  }

  if (current.length) blocks.push(current.join('\n'));

  return blocks;
}

/** A bold phrase that ends like a title or label ("For engineers:", "Split Settings."), not mid-sentence. */
const LEAD_END = /[.:!?)。：！？؟]\s*$/;
/** Punctuation that attaches to the preceding word and should never be stranded on a new line after `</strong>`. */
const ATTACHED_PUNCT = /^[,.;:!?)\]—–'’”。，、；：！？؟،؛）」】]/;

export interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: HastNode[];
}

const textOf = (node: HastNode): string =>
  (node.value ?? '') + (node.children ?? []).map(textOf).join('');

/**
 * Whether a list item opens with a bold title/label that should sit on its own line in a roomy list.
 * Stays inline when the bold phrase runs on mid-sentence ("**Add a button**, and…") or when punctuation
 * is attached right after the closing `**` ("**Findings (resolved)**:"), so it isn't stranded on its own line.
 */
export function isBoldLead(children: HastNode[] | undefined): boolean {
  if (!children) return false;
  const firstIndex = children.findIndex(
    c => c.type !== 'text' || c.value?.trim(),
  );

  const first = firstIndex === -1 ? undefined : children[firstIndex];
  if (!first || first.type !== 'element' || first.tagName !== 'strong')
    return false;

  const after = children[firstIndex + 1];
  if (after?.type === 'text' && after.value && ATTACHED_PUNCT.test(after.value))
    return false;

  return (
    LEAD_END.test(textOf(first)) ||
    (after?.type === 'text' && (after.value?.startsWith('\n') ?? false))
  );
}

/** A fence opening a code block, after the quote and list markers it's nested in. */
const NESTED_FENCE =
  /^((?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])[ \t]))*)[ \t]*(`{3,}(?=[^`]*$)|~{3,})/;

/** What's left of a line inside `depth` quotes, or null when it's outside them. */
function insideQuotes(line: string, depth: number): string | null {
  for (let i = 0; i < depth; i++) {
    const marker = /^[ \t]*>/.exec(line);
    if (!marker) return null;
    line = line.slice(marker[0].length);
  }

  return line;
}

/**
 * Whether a block ends inside a code fence that hasn't been closed yet, as one being streamed does. The fence may be in
 * a quote or a list item.
 */
export function endsInOpenFence(block: string): boolean {
  let fence: {marker: string; quotes: number} | null = null;

  const lines = block.split('\n');

  for (const [i, line] of lines.entries()) {
    if (fence) {
      const inside = insideQuotes(line, fence.quotes);

      if (inside !== null) {
        const closing = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(inside)?.[1];
        if (closing?.startsWith(fence.marker)) fence = null;
        continue;
      }

      // The last line may not have all its quote markers yet.
      if (i === lines.length - 1 && /^[ \t>]*$/.test(line)) continue;
      // The quote ended, and the fence with it.
      fence = null;
    }

    const opening = NESTED_FENCE.exec(line);
    if (opening)
      fence = {
        marker: opening[2]!,
        quotes: opening[1]!.split('>').length - 1,
      };
  }

  return fence !== null;
}
