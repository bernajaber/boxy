import {TextSelection, type Transaction} from '@tiptap/pm/state';
import {
  NodeViewContent,
  NodeViewWrapper,
  type ReactNodeViewProps,
} from '@tiptap/react';
import {useEffect, useState} from 'react';

import {MermaidFrame} from '@/components/mermaid-block';

/** A Mermaid code block in a Markdown file: its diagram, or its code to edit. */
export function MermaidView({node, editor, getPos}: ReactNodeViewProps) {
  const code = node.textContent;

  /** Whether the cursor is in this block's text. */
  const cursorInside = () => {
    const pos = getPos();
    const {selection} = editor.state;

    return (
      pos !== undefined &&
      selection instanceof TextSelection &&
      selection.$from.sameParent(selection.$to) &&
      selection.$from.depth > 0 &&
      selection.$from.before() === pos
    );
  };

  // A block just made by typing its fence starts as code: there's nothing to draw yet.
  const [source, setSource] = useState(
    () => !code.trim() || (editor.isFocused && cursorInside()),
  );

  // Moving the cursor into a drawn diagram, or editing it, shows its code: the text is never changed out of sight.
  // The agent's edits, and the source pane's, leave it as it is.
  useEffect(() => {
    const onTransaction = ({transaction}: {transaction: Transaction}) => {
      if (transaction.getMeta('preventUpdate')) return;
      if (!transaction.selectionSet && !transaction.docChanged) return;
      if (cursorInside()) setSource(true);
    };

    editor.on('transaction', onTransaction);

    return () => {
      editor.off('transaction', onTransaction);
    };
  });

  return (
    <NodeViewWrapper>
      <MermaidFrame
        code={code}
        source={source}
        onSourceChange={setSource}
        className="loop-mermaid"
      >
        <pre dir="ltr">
          <NodeViewContent<'code'> as="code" />
        </pre>
      </MermaidFrame>
    </NodeViewWrapper>
  );
}
