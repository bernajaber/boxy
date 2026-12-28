import type {Editor} from '@tiptap/react';
import {
  BoldIcon,
  CheckIcon,
  CodeIcon,
  ItalicIcon,
  LinkIcon,
  StrikethroughIcon,
  UnlinkIcon,
} from 'lucide-react';
import {useEffect, useRef, useState} from 'react';

import {keyHint} from '@/lib/shortcut-labels';
import {cn} from '@/lib/utils';

export function BubbleBar({
  editor,
  containerRef,
}: {
  editor: Editor;
  containerRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [pos, setPos] = useState<{top: number; left: number} | null>(null);
  const [linkMode, setLinkMode] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const bar = useRef<HTMLDivElement>(null);

  const close = () => {
    setPos(null);
    setLinkMode(false);
  };

  useEffect(() => {
    const update = () => {
      const {state, view} = editor;
      const {selection} = state;
      const container = containerRef.current;

      if (
        !container ||
        selection.empty ||
        editor.isActive('codeBlock') ||
        selection.from === selection.to
      ) {
        setPos(null);
        setLinkMode(false);

        return;
      }

      // Only show for non-empty text selections
      const text = state.doc
        .textBetween(selection.from, selection.to, ' ')
        .trim();

      if (!text) {
        setPos(null);
        setLinkMode(false);

        return;
      }

      const start = view.coordsAtPos(selection.from);
      const end = view.coordsAtPos(selection.to);
      const rect = container.getBoundingClientRect();
      const midX = (start.left + end.right) / 2 - rect.left;
      const top = Math.max(8, Math.min(start.top, end.top) - rect.top - 42);
      const left = Math.max(12, Math.min(rect.width - 260, midX - 105));
      setPos({top, left});
    };

    // The link field takes the focus as it opens
    const onBlur = ({event}: {event: FocusEvent}) => {
      if (!bar.current?.contains(event.relatedTarget as Node | null)) close();
    };

    editor.on('selectionUpdate', update);
    editor.on('transaction', update);
    editor.on('blur', onBlur);

    return () => {
      editor.off('selectionUpdate', update);
      editor.off('transaction', update);
      editor.off('blur', onBlur);
    };
  }, [editor, containerRef]);

  if (!pos) return null;

  const isLink = editor.isActive('link');

  return (
    <div
      ref={bar}
      onBlur={e => {
        // Going to another app, e.g. to copy the address, leaves the field focused in the page
        if (e.target === document.activeElement) return;
        const to = e.relatedTarget;
        if (editor.view.dom.contains(to)) setLinkMode(false);
        else if (!bar.current?.contains(to)) close();
      }}
      onMouseDown={e => {
        if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
      }}
      style={{top: pos.top, left: pos.left}}
      className="absolute z-40 flex items-center gap-0.5 rounded-[8px] border border-hairline bg-surface-card px-1 py-1 shadow-(--shadow-md)"
    >
      {linkMode ? (
        <form
          onSubmit={e => {
            e.preventDefault();
            const href = linkUrl.trim();

            if (href) {
              editor
                .chain()
                .focus()
                .extendMarkRange('link')
                .setLink({href})
                .run();
            } else {
              editor.chain().focus().unsetLink().run();
            }

            setLinkMode(false);
          }}
          className="flex items-center gap-1 px-1"
        >
          <input
            type="text"
            autoFocus
            value={linkUrl}
            onChange={e => setLinkUrl(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setLinkMode(false);
                editor.commands.focus();
              }
            }}
            placeholder="https://…"
            className="w-44 bg-transparent font-mono text-[12px] text-ink outline-none"
          />
          <button
            type="submit"
            title="Apply link"
            className="flex size-5 cursor-pointer items-center justify-center rounded text-ink hover:bg-floor-hover"
          >
            <CheckIcon size={12} />
          </button>
          {isLink && (
            <button
              type="button"
              title="Remove link"
              onClick={() => {
                editor.chain().focus().unsetLink().run();
                setLinkMode(false);
              }}
              className="flex size-5 cursor-pointer items-center justify-center rounded text-muted-ink hover:bg-floor-hover hover:text-ink"
            >
              <UnlinkIcon size={12} />
            </button>
          )}
        </form>
      ) : (
        <>
          <BarBtn
            label={`Bold (${keyHint('B')})`}
            active={editor.isActive('bold')}
            onClick={() => editor.chain().focus().toggleBold().run()}
          >
            <BoldIcon size={13} />
          </BarBtn>
          <BarBtn
            label={`Italic (${keyHint('I')})`}
            active={editor.isActive('italic')}
            onClick={() => editor.chain().focus().toggleItalic().run()}
          >
            <ItalicIcon size={13} />
          </BarBtn>
          <BarBtn
            label={`Inline code (${keyHint('E')})`}
            active={editor.isActive('code')}
            onClick={() => editor.chain().focus().toggleCode().run()}
          >
            <CodeIcon size={13} />
          </BarBtn>
          <BarBtn
            label="Strikethrough"
            active={editor.isActive('strike')}
            onClick={() => editor.chain().focus().toggleStrike().run()}
          >
            <StrikethroughIcon size={13} />
          </BarBtn>
          <span className="mx-0.5 h-3.5 w-px bg-hairline-soft" />
          <BarBtn
            label="Link"
            active={isLink}
            onClick={() => {
              const current = editor.getAttributes('link').href ?? '';
              setLinkUrl(String(current));
              setLinkMode(true);
            }}
          >
            <LinkIcon size={13} />
          </BarBtn>
        </>
      )}
    </div>
  );
}

function BarBtn({
  label,
  active,
  onClick,
  children,
}: {
  label: string;
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'flex size-6 cursor-pointer items-center justify-center rounded-[5px] transition-colors',
        active
          ? 'bg-selected text-ink'
          : 'text-muted-ink hover:bg-floor-hover hover:text-ink',
      )}
    >
      {children}
    </button>
  );
}
