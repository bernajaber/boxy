import {CodeBlock} from '@tiptap/extension-code-block';
import type {Node as PmNode} from '@tiptap/pm/model';
import {type NodeViewRenderer, ReactNodeViewRenderer} from '@tiptap/react';

import {isShortcut} from '@/lib/shortcuts';

import {MermaidView} from './mermaid-view';

const isMermaid = (node: PmNode) =>
  /^mermaid(\s|$)/i.test(String(node.attrs.language ?? '').trim());

const renderMermaid = ReactNodeViewRenderer(MermaidView, {
  // The bar and the diagram aren't text: a click there would put the cursor in the code, which shows it.
  stopEvent: ({event}) => {
    if (/^(drag|drop)/.test(event.type)) return false;
    // Saving works from the bar's buttons too.
    if (event instanceof KeyboardEvent && isShortcut('save-file', event))
      return false;
    const target = event.target;
    if (!(target instanceof Element)) return false;
    if (target.closest('[data-node-view-content]')) return false;
    // Nor may the browser move the cursor itself. Buttons still take the focus.
    if (event.type === 'mousedown' && !target.closest('button'))
      event.preventDefault();

    return true;
  },
  // A block whose language changed to another is drawn again, as plain code.
  update: ({newNode, updateProps}) => {
    if (!isMermaid(newNode)) return false;
    updateProps();

    return true;
  },
});

/** Code blocks, with Mermaid ones shown as their diagram until their code is asked for or edited. */
export const MermaidCodeBlock = CodeBlock.extend({
  addNodeView() {
    return (props => {
      // ProseMirror draws a node itself when its view is missing.
      if (!isMermaid(props.node)) return undefined;

      return renderMermaid(props);
    }) as NodeViewRenderer;
  },
});
