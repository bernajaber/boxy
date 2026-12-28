import Image from '@tiptap/extension-image';
import {TableCell, TableHeader} from '@tiptap/extension-table';
import {NodeSelection, TextSelection} from '@tiptap/pm/state';
import {
  Extension,
  Mark,
  mergeAttributes,
  Node,
  ReactNodeViewRenderer,
} from '@tiptap/react';

import {
  FrontmatterView,
  InlineImageView,
  RawHtmlView,
  SourceView,
  WorkspaceImageView,
} from './node-views';

export {DocEditorContext} from './doc-context';

export const SubscriptMark = Mark.create({
  name: 'subscript',

  parseHTML() {
    return [{tag: 'sub'}];
  },

  renderHTML({HTMLAttributes}) {
    return ['sub', HTMLAttributes, 0];
  },
});

export const SuperscriptMark = Mark.create({
  name: 'superscript',

  parseHTML() {
    return [{tag: 'sup'}];
  },

  renderHTML({HTMLAttributes}) {
    return ['sup', HTMLAttributes, 0];
  },
});

export const KbdMark = Mark.create({
  name: 'kbd',

  parseHTML() {
    return [{tag: 'kbd'}];
  },

  renderHTML({HTMLAttributes}) {
    return ['kbd', HTMLAttributes, 0];
  },
});

export const FrontmatterNode = Node.create({
  name: 'frontmatter',
  group: 'block',
  atom: true,
  draggable: false,
  selectable: true,

  addAttributes() {
    return {
      content: {default: ''},
    };
  },

  parseHTML() {
    return [{tag: 'div[data-frontmatter]'}];
  },

  renderHTML({HTMLAttributes}) {
    return ['div', mergeAttributes(HTMLAttributes, {'data-frontmatter': ''})];
  },

  addNodeView() {
    return ReactNodeViewRenderer(FrontmatterView);
  },
});

export const HtmlCommentNode = Node.create({
  name: 'htmlComment',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      content: {default: ''},
    };
  },

  parseHTML() {
    return [{tag: 'div[data-html-comment]'}];
  },

  renderHTML({HTMLAttributes}) {
    return ['div', mergeAttributes(HTMLAttributes, {'data-html-comment': ''})];
  },

  addNodeView() {
    return ReactNodeViewRenderer(SourceView);
  },
});

export const RawHtmlNode = Node.create({
  name: 'rawHtml',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      content: {default: ''},
    };
  },

  parseHTML() {
    return [{tag: 'div[data-raw-html]'}];
  },

  renderHTML({HTMLAttributes}) {
    return ['div', mergeAttributes(HTMLAttributes, {'data-raw-html': ''})];
  },

  addNodeView() {
    return ReactNodeViewRenderer(RawHtmlView);
  },
});

/** Markdown the editor has no other node for, e.g. link definitions: shown and edited as its source. */
export const RawMarkdownNode = Node.create({
  name: 'rawMarkdown',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      content: {default: ''},
    };
  },

  parseHTML() {
    return [{tag: 'div[data-raw-markdown]'}];
  },

  renderHTML({HTMLAttributes}) {
    return ['div', mergeAttributes(HTMLAttributes, {'data-raw-markdown': ''})];
  },

  addNodeView() {
    return ReactNodeViewRenderer(SourceView);
  },
});

const textAlignAttribute = {
  textAlign: {
    default: null as 'left' | 'center' | 'right' | null,
    parseHTML: (element: HTMLElement) => {
      const align = element.style.textAlign || element.getAttribute('align');

      return align === 'left' || align === 'center' || align === 'right'
        ? align
        : null;
    },
    renderHTML: (attributes: {textAlign?: string | null}) =>
      attributes.textAlign
        ? {style: `text-align: ${attributes.textAlign}`}
        : {},
  },
};

export const AlignedTableHeader = TableHeader.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...textAlignAttribute,
    };
  },
});

export const AlignedTableCell = TableCell.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...textAlignAttribute,
    };
  },
});

export const WorkspaceImageNode = Image.extend({
  inline: false,
  group: 'block',
  draggable: true,

  addNodeView() {
    return ReactNodeViewRenderer(WorkspaceImageView);
  },
});

export const InlineImageNode = Node.create({
  name: 'inlineImage',
  group: 'inline',
  inline: true,
  atom: true,
  draggable: true,

  addAttributes() {
    return {
      src: {default: ''},
      alt: {default: ''},
      title: {default: null},
    };
  },

  parseHTML() {
    return [{tag: 'img[data-inline-image]', priority: 60}];
  },

  renderHTML({HTMLAttributes}) {
    return ['img', mergeAttributes(HTMLAttributes, {'data-inline-image': ''})];
  },

  addNodeView() {
    return ReactNodeViewRenderer(InlineImageView);
  },
});

const ATOM_BLOCKS = new Set([
  'horizontalRule',
  'image',
  'htmlComment',
  'rawHtml',
  'rawMarkdown',
  'frontmatter',
]);

/**
 * Block-aware keyboard semantics for Enter, Mod-Enter, Tab, and Backspace at every cursor position.
 */
export const MarkdownKeymap = Extension.create({
  name: 'markdownKeymap',
  priority: 1000,

  addKeyboardShortcuts() {
    return {
      Enter: ({editor}) => {
        const {state} = editor;
        const {selection} = state;

        // 1. Selected atom block (image, divider, comment, rawHtml, frontmatter): insert paragraph below.
        if (
          selection instanceof NodeSelection &&
          ATOM_BLOCKS.has(selection.node.type.name)
        ) {
          const after = selection.to;
          const tr = state.tr.insert(
            after,
            state.schema.nodes.paragraph!.create(),
          );

          tr.setSelection(TextSelection.create(tr.doc, after + 1));
          editor.view.dispatch(tr.scrollIntoView());

          return true;
        }

        const {$from, empty} = selection;
        const parent = $from.parent;

        // 2. Inside a heading:
        //    - Empty heading -> convert to paragraph.
        //    - Start of non-empty heading -> insert paragraph above, keep heading intact.
        //    - End of heading -> insert paragraph below.
        //    - Middle of heading -> split at cursor and turn the second half into a paragraph.
        if (parent.type.name === 'heading' && empty) {
          if (parent.content.size === 0) {
            return editor.commands.setParagraph();
          }

          if ($from.parentOffset === 0) {
            const before = $from.before();
            const tr = state.tr.insert(
              before,
              state.schema.nodes.paragraph!.create(),
            );

            // Keep cursor at the start of the heading (shifted forward by the new 2-unit empty paragraph)
            tr.setSelection(TextSelection.create(tr.doc, $from.pos + 2));
            editor.view.dispatch(tr.scrollIntoView());

            return true;
          }

          if ($from.parentOffset === parent.content.size) {
            const after = $from.after();
            const tr = state.tr.insert(
              after,
              state.schema.nodes.paragraph!.create(),
            );

            tr.setSelection(TextSelection.create(tr.doc, after + 1));
            editor.view.dispatch(tr.scrollIntoView());

            return true;
          }

          // Middle of heading: split and make trailing node a paragraph
          const tr = state.tr.split($from.pos, 1, [
            {type: state.schema.nodes.paragraph!},
          ]);

          editor.view.dispatch(tr.scrollIntoView());

          return true;
        }

        // 3. Inside a code block:
        //    - Pressing Enter at the very end when already on a trailing blank line exits the code block.
        //    - Otherwise inserts newline with preserved leading indentation.
        if (parent.type.name === 'codeBlock' && empty) {
          const textBefore = parent.textBetween(
            0,
            $from.parentOffset,
            '\n',
            '\0',
          );

          const atEnd = $from.parentOffset === parent.content.size;

          if (atEnd && textBefore.endsWith('\n') && textBefore.length > 0) {
            const tr = state.tr.delete($from.pos - 1, $from.pos);
            const after = tr.mapping.map($from.after());
            tr.insert(after, state.schema.nodes.paragraph!.create());
            tr.setSelection(TextSelection.create(tr.doc, after + 1));
            editor.view.dispatch(tr.scrollIntoView());

            return true;
          }

          const lastNl = textBefore.lastIndexOf('\n');
          const currentLine =
            lastNl === -1 ? textBefore : textBefore.slice(lastNl + 1);

          const indent = /^[ \t]*/.exec(currentLine)?.[0] ?? '';
          editor.view.dispatch(
            state.tr.insertText(`\n${indent}`).scrollIntoView(),
          );

          return true;
        }

        // 4. Empty trailing paragraph inside a blockquote -> lift out of blockquote.
        if (
          empty &&
          parent.type.name === 'paragraph' &&
          parent.content.size === 0 &&
          $from.depth >= 2 &&
          $from.node($from.depth - 1).type.name === 'blockquote'
        ) {
          const quoteNode = $from.node($from.depth - 1);
          const isLastChild =
            $from.index($from.depth - 1) === quoteNode.childCount - 1;

          if (isLastChild) {
            return editor.commands.lift('blockquote');
          }
        }

        return false;
      },

      'Mod-Enter': ({editor}) => {
        const {$from} = editor.state.selection;

        if ($from.parent.type.name === 'codeBlock') {
          const after = $from.after();
          const tr = editor.state.tr.insert(
            after,
            editor.state.schema.nodes.paragraph!.create(),
          );

          tr.setSelection(TextSelection.create(tr.doc, after + 1));
          editor.view.dispatch(tr.scrollIntoView());

          return true;
        }

        return false;
      },

      Tab: ({editor}) => {
        const {$from} = editor.state.selection;

        if ($from.parent.type.name === 'codeBlock') {
          editor.view.dispatch(editor.state.tr.insertText('  '));

          return true;
        }

        if (editor.isActive('taskItem')) {
          return editor.commands.sinkListItem('taskItem');
        }

        if (editor.isActive('listItem')) {
          return editor.commands.sinkListItem('listItem');
        }

        return false;
      },

      'Shift-Tab': ({editor}) => {
        if (editor.isActive('taskItem')) {
          return editor.commands.liftListItem('taskItem');
        }

        if (editor.isActive('listItem')) {
          return editor.commands.liftListItem('listItem');
        }

        return false;
      },

      Backspace: ({editor}) => {
        const {state} = editor;
        const {selection} = state;
        if (!selection.empty) return false;
        const {$from} = selection;
        if ($from.parentOffset !== 0) return false;

        // Start of heading -> convert to paragraph first
        if ($from.parent.type.name === 'heading') {
          return editor.commands.setParagraph();
        }

        // Start of empty codeBlock -> convert to paragraph
        if (
          $from.parent.type.name === 'codeBlock' &&
          $from.parent.content.size === 0
        ) {
          return editor.commands.setParagraph();
        }

        // Start of first paragraph in blockquote -> lift out of blockquote
        if (
          $from.parent.type.name === 'paragraph' &&
          $from.depth >= 2 &&
          $from.node($from.depth - 1).type.name === 'blockquote' &&
          $from.index($from.depth - 1) === 0
        ) {
          return editor.commands.lift('blockquote');
        }

        // Start of paragraph immediately after an atom block -> select the atom block first
        if (
          $from.parent.type.name === 'paragraph' &&
          $from.depth === 1 &&
          $from.index(0) > 0
        ) {
          const prevIndex = $from.index(0) - 1;
          const prevNode = state.doc.child(prevIndex);

          if (ATOM_BLOCKS.has(prevNode.type.name)) {
            const prevPos = $from.before() - prevNode.nodeSize;
            const tr = state.tr.setSelection(
              NodeSelection.create(state.doc, prevPos),
            );

            editor.view.dispatch(tr.scrollIntoView());

            return true;
          }
        }

        return false;
      },
    };
  },
});
