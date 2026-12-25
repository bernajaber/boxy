import type {Editor} from '@tiptap/react';
import {
  CheckSquareIcon,
  Code2Icon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ImageIcon,
  ListIcon,
  ListOrderedIcon,
  MessageSquareCodeIcon,
  MinusIcon,
  PilcrowIcon,
  QuoteIcon,
  TableIcon,
} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import {cn} from '@/lib/utils';

export interface SlashCommandItem {
  id: string;
  label: string;
  hint: string;
  shortcut: string;
  keywords: string[];
  icon: typeof PilcrowIcon;
  run: (editor: Editor, helpers: {openImagePicker: () => void}) => void;
}

const SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: 'paragraph',
    label: 'Text',
    hint: 'Plain body paragraph',
    shortcut: '',
    keywords: ['text', 'paragraph', 'p'],
    icon: PilcrowIcon,
    run: editor => editor.chain().focus().setParagraph().run(),
  },
  {
    id: 'h1',
    label: 'Heading 1',
    hint: 'Large section title',
    shortcut: '#',
    keywords: ['h1', 'heading', 'title'],
    icon: Heading1Icon,
    run: editor => editor.chain().focus().setHeading({level: 1}).run(),
  },
  {
    id: 'h2',
    label: 'Heading 2',
    hint: 'Medium section heading',
    shortcut: '##',
    keywords: ['h2', 'heading', 'subtitle'],
    icon: Heading2Icon,
    run: editor => editor.chain().focus().setHeading({level: 2}).run(),
  },
  {
    id: 'h3',
    label: 'Heading 3',
    hint: 'Small subsection heading',
    shortcut: '###',
    keywords: ['h3', 'heading'],
    icon: Heading3Icon,
    run: editor => editor.chain().focus().setHeading({level: 3}).run(),
  },
  {
    id: 'bullet',
    label: 'Bullet list',
    hint: 'Simple unordered list',
    shortcut: '-',
    keywords: ['bullet', 'list', 'ul'],
    icon: ListIcon,
    run: editor => editor.chain().focus().toggleBulletList().run(),
  },
  {
    id: 'ordered',
    label: 'Numbered list',
    hint: 'Ordered step list',
    shortcut: '1.',
    keywords: ['numbered', 'ordered', 'ol', 'list'],
    icon: ListOrderedIcon,
    run: editor => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    id: 'todo',
    label: 'To-do list',
    hint: 'Track tasks with checkboxes',
    shortcut: '[]',
    keywords: ['todo', 'task', 'checkbox', 'check'],
    icon: CheckSquareIcon,
    run: editor => editor.chain().focus().toggleTaskList().run(),
  },
  {
    id: 'quote',
    label: 'Quote / Callout',
    hint: 'Highlight a note or quote',
    shortcut: '>',
    keywords: ['quote', 'callout', 'blockquote'],
    icon: QuoteIcon,
    run: editor => editor.chain().focus().toggleBlockquote().run(),
  },
  {
    id: 'code',
    label: 'Code block',
    hint: 'Fenced monospace snippet',
    shortcut: '```',
    keywords: ['code', 'snippet', 'pre', 'fence'],
    icon: Code2Icon,
    run: editor => editor.chain().focus().toggleCodeBlock().run(),
  },
  {
    id: 'image',
    label: 'Image',
    hint: 'Upload, paste, or link an image',
    shortcut: '',
    keywords: ['image', 'img', 'picture', 'photo', 'screenshot'],
    icon: ImageIcon,
    run: (_editor, {openImagePicker}) => openImagePicker(),
  },
  {
    id: 'table',
    label: 'Table',
    hint: 'Insert a 3×3 Markdown table',
    shortcut: '',
    keywords: ['table', 'grid', 'columns'],
    icon: TableIcon,
    run: editor =>
      editor
        .chain()
        .focus()
        .insertTable({rows: 3, cols: 3, withHeaderRow: true})
        .run(),
  },
  {
    id: 'divider',
    label: 'Divider',
    hint: 'Horizontal section break',
    shortcut: '---',
    keywords: ['divider', 'hr', 'line', 'rule'],
    icon: MinusIcon,
    run: editor => editor.chain().focus().setHorizontalRule().run(),
  },
  {
    id: 'comment',
    label: 'HTML comment',
    hint: 'Hidden note in Markdown source',
    shortcut: '<!--',
    keywords: ['comment', 'html', 'note'],
    icon: MessageSquareCodeIcon,
    run: editor =>
      editor
        .chain()
        .focus()
        .insertContent({type: 'htmlComment', attrs: {content: ''}})
        .run(),
  },
];

export interface SlashState {
  query: string;
  range: {from: number; to: number} | null;
  top: number;
  left: number;
}

export function SlashMenu({
  editor,
  state,
  onClose,
  onOpenImagePicker,
}: {
  editor: Editor;
  state: SlashState;
  onClose: () => void;
  onOpenImagePicker: () => void;
}) {
  const [selection, setSelection] = useState({query: state.query, index: 0});
  const selectedIndex = selection.query === state.query ? selection.index : 0;
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const items = useMemo(() => {
    const q = state.query.trim().toLowerCase();
    if (!q) return SLASH_COMMANDS;

    return SLASH_COMMANDS.filter(
      item =>
        item.label.toLowerCase().includes(q) ||
        item.hint.toLowerCase().includes(q) ||
        item.keywords.some(k => k.includes(q)),
    );
  }, [state.query]);

  const execute = useCallback(
    (item: SlashCommandItem) => {
      if (state.range) {
        editor.chain().focus().deleteRange(state.range).run();
      }

      onClose();
      item.run(editor, {openImagePicker: onOpenImagePicker});
    },
    [editor, state.range, onClose, onOpenImagePicker],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (items.length === 0) {
        if (e.key === 'Escape') {
          e.preventDefault();
          onClose();
        }

        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        e.stopPropagation();
        setSelection(prev => {
          const cur = prev.query === state.query ? prev.index : 0;

          return {query: state.query, index: (cur + 1) % items.length};
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        e.stopPropagation();
        setSelection(prev => {
          const cur = prev.query === state.query ? prev.index : 0;

          return {
            query: state.query,
            index: (cur - 1 + items.length) % items.length,
          };
        });
      } else if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        const picked = items[selectedIndex] ?? items[0];
        if (picked) execute(picked);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };

    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onPointerDown, true);

    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [items, selectedIndex, onClose, execute, state.query]);

  useEffect(() => {
    const el = listRef.current?.children[selectedIndex] as
      | HTMLElement
      | undefined;

    el?.scrollIntoView({block: 'nearest'});
  }, [selectedIndex]);

  return (
    <div
      ref={menuRef}
      onMouseDown={e => e.preventDefault()}
      style={{top: state.top, left: state.left}}
      className="absolute z-40 w-64 overflow-hidden rounded-[10px] border border-hairline bg-surface-card py-1 shadow-(--shadow-md)"
    >
      <div className="px-2.5 py-1 text-[11px] font-medium tracking-wide text-muted-soft uppercase">
        Insert block
      </div>
      <div ref={listRef} className="max-h-72 overflow-y-auto">
        {items.length === 0 ? (
          <div className="px-2.5 py-2 type-caption text-muted-ink">
            No matching blocks
          </div>
        ) : (
          items.map((item, i) => {
            const Icon = item.icon;

            return (
              <button
                key={item.id}
                type="button"
                onClick={() => execute(item)}
                onMouseEnter={() =>
                  setSelection({query: state.query, index: i})
                }
                className={cn(
                  'flex w-full cursor-pointer items-center gap-2.5 px-2.5 py-1.5 text-left transition-colors',
                  i === selectedIndex
                    ? 'bg-floor-hover text-ink'
                    : 'text-muted-ink hover:bg-floor-hover',
                )}
              >
                <span className="flex size-6 shrink-0 items-center justify-center rounded-[5px] border border-hairline-soft bg-surface text-muted-ink">
                  <Icon size={13} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block type-small leading-tight font-medium text-ink">
                    {item.label}
                  </span>
                  <span className="block truncate text-[11px] text-muted-soft">
                    {item.hint}
                  </span>
                </span>
                {item.shortcut && (
                  <span className="shrink-0 font-mono text-[11px] text-muted-soft">
                    {item.shortcut}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
