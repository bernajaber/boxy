import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import {unified} from 'unified';

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  [key: string]: unknown;
}

const parser = unified().use(remarkParse).use(remarkGfm).freeze();

const MARKS = new Set(['strong', 'emphasis', 'delete', 'link']);

/** A node without what readers don't see: positions, line wrapping, and how its formatting is nested. */
function simplify(node: MdNode, marks: string[] = []): object[] {
  const {position: _position, spread: _spread, children, ...own} = node;

  if (MARKS.has(node.type)) {
    const inside = [...marks, JSON.stringify(own)].sort();

    return children!.flatMap(child => simplify(child, inside));
  }

  if (
    node.type === 'break' ||
    (node.type === 'html' && /^<br\s*\/?>$/i.test(own.value!))
  )
    return [{type: 'break'}];

  if (node.type === 'html')
    own.value = own
      .value!.replace(/\s+/g, ' ')
      .replace(/^<!-- | -->$/g, edge => edge.trim());

  if (node.type === 'inlineCode') own.value = own.value!.replace(/\n/g, ' ');

  // One entry per word, so it doesn't matter where the formatting around the spaces starts and ends.
  if (node.type === 'text')
    return own
      .value!.split(/\s+/)
      .filter(Boolean)
      .map(word => ({word, marks}));

  return [
    {...own, marks, children: children?.flatMap(child => simplify(child))},
  ];
}

/** Whether two pieces of Markdown read as the same document to a CommonMark and GFM parser. */
export function sameMeaning(a: string, b: string): boolean {
  const [one, other] = [a, b].map(markdown =>
    JSON.stringify(simplify(parser.parse(markdown) as MdNode)),
  );

  return one === other;
}
