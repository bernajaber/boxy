import {TextSelection} from '@tiptap/pm/state';
import type {Editor} from '@tiptap/react';
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckSquareIcon,
  Code2Icon,
  CopyIcon,
  GripVerticalIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  ListIcon,
  ListOrderedIcon,
  PilcrowIcon,
  PlusIcon,
  QuoteIcon,
  Trash2Icon,
} from 'lucide-react';
import {useEffect, useState} from 'react';

interface HoveredBlock {
  pos: number;
  index: number;
  nodeSize: number;
  top: number;
}

export function BlockGutter({
  editor,
  containerRef,
  onAddBelow,
}: {
  editor: Editor;
  containerRef: React.RefObject<HTMLDivElement | null>;
  onAddBelow: (afterPos: number, coords: {top: number; left: number}) => void;
}) {
  const [hovered, setHovered] = useState<HoveredBlock | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const onMove = (e: MouseEvent) => {
      if (menuOpen) return;
      const pm = container.querySelector<HTMLElement>('.ProseMirror');
      if (!pm) return;
      const pmRect = pm.getBoundingClientRect();

      // Only track when pointer is inside the editor band (including the left gutter)
      if (e.clientX < pmRect.left - 56 || e.clientX > pmRect.right + 12) {
        setHovered(null);

        return;
      }

      const containerRect = container.getBoundingClientRect();
      const children = Array.from(pm.children) as HTMLElement[];
      let found: HoveredBlock | null = null;
      let docOffset = 0;

      for (
        let i = 0;
        i < editor.state.doc.childCount && i < children.length;
        i++
      ) {
        const child = editor.state.doc.child(i);
        const el = children[i]!;
        const r = el.getBoundingClientRect();

        if (e.clientY >= r.top - 4 && e.clientY <= r.bottom + 4) {
          if (child.type.name !== 'frontmatter') {
            found = {
              pos: docOffset,
              index: i,
              nodeSize: child.nodeSize,
              top:
                r.top -
                containerRect.top +
                Math.min(4, Math.max(0, (r.height - 20) / 2)),
            };
          }

          break;
        }

        docOffset += child.nodeSize;
      }

      setHovered(found);
    };

    const onLeave = () => {
      if (!menuOpen) setHovered(null);
    };

    container.addEventListener('mousemove', onMove);
    container.addEventListener('mouseleave', onLeave);

    return () => {
      container.removeEventListener('mousemove', onMove);
      container.removeEventListener('mouseleave', onLeave);
    };
  }, [editor, containerRef, menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = () => setMenuOpen(false);
    window.addEventListener('mousedown', close);

    return () => window.removeEventListener('mousedown', close);
  }, [menuOpen]);

  if (!hovered) return null;

  const {pos, index, nodeSize, top} = hovered;
  const childCount = editor.state.doc.childCount;

  const selectInsideBlock = () => {
    const node = editor.state.doc.nodeAt(pos);
    if (!node) return;
    const targetPos = Math.min(pos + 1, editor.state.doc.content.size);
    const tr = editor.state.tr.setSelection(
      TextSelection.near(editor.state.doc.resolve(targetPos)),
    );

    editor.view.dispatch(tr);
    editor.commands.focus();
  };

  const duplicateBlock = () => {
    const node = editor.state.doc.nodeAt(pos);
    if (!node) return;
    const tr = editor.state.tr.insert(pos + nodeSize, node.copy(node.content));
    editor.view.dispatch(tr);
    setMenuOpen(false);
  };

  const deleteBlock = () => {
    if (childCount <= 1) {
      editor.chain().focus().clearContent().run();
    } else {
      const tr = editor.state.tr.delete(pos, pos + nodeSize);
      editor.view.dispatch(tr);
    }

    setMenuOpen(false);
    setHovered(null);
  };

  const moveBlock = (dir: -1 | 1) => {
    const targetIndex = index + dir;
    if (targetIndex < 0 || targetIndex >= childCount) return;
    const node = editor.state.doc.child(index);
    const neighbor = editor.state.doc.child(targetIndex);
    if (neighbor.type.name === 'frontmatter') return;
    const tr = editor.state.tr;

    if (dir === -1) {
      const prevPos = pos - neighbor.nodeSize;
      tr.delete(pos, pos + node.nodeSize);
      tr.insert(prevPos, node);
    } else {
      const nextEnd = pos + node.nodeSize + neighbor.nodeSize;
      tr.insert(nextEnd, node);
      tr.delete(pos, pos + node.nodeSize);
    }

    editor.view.dispatch(tr.scrollIntoView());
    setMenuOpen(false);
  };

  const turnInto = (action: () => void) => {
    selectInsideBlock();
    action();
    setMenuOpen(false);
  };

  return (
    <div
      style={{top}}
      className="absolute left-3 z-30 flex items-center gap-0.5 sm:left-4"
      onMouseDown={e => e.stopPropagation()}
    >
      <button
        type="button"
        title="Insert block below"
        onClick={() => {
          setMenuOpen(false);
          onAddBelow(pos + nodeSize, {top: top + 24, left: 52});
        }}
        className="flex size-5 cursor-pointer items-center justify-center rounded-[4px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
      >
        <PlusIcon size={13} />
      </button>
      <button
        type="button"
        title="Block options"
        onClick={() => setMenuOpen(o => !o)}
        className="flex size-5 cursor-pointer items-center justify-center rounded-[4px] text-muted-soft transition-colors hover:bg-floor-hover hover:text-ink"
      >
        <GripVerticalIcon size={13} />
      </button>

      {menuOpen && (
        <div className="absolute top-6 left-0 z-40 w-48 overflow-hidden rounded-[10px] border border-hairline bg-surface-card py-1 shadow-(--shadow-md)">
          <div className="px-2.5 py-1 text-[11px] font-medium text-muted-soft">
            Turn into
          </div>
          <MenuBtn
            icon={PilcrowIcon}
            label="Text"
            onClick={() =>
              turnInto(() => editor.chain().focus().setParagraph().run())
            }
          />
          <MenuBtn
            icon={Heading1Icon}
            label="Heading 1"
            onClick={() =>
              turnInto(() =>
                editor.chain().focus().setHeading({level: 1}).run(),
              )
            }
          />
          <MenuBtn
            icon={Heading2Icon}
            label="Heading 2"
            onClick={() =>
              turnInto(() =>
                editor.chain().focus().setHeading({level: 2}).run(),
              )
            }
          />
          <MenuBtn
            icon={Heading3Icon}
            label="Heading 3"
            onClick={() =>
              turnInto(() =>
                editor.chain().focus().setHeading({level: 3}).run(),
              )
            }
          />
          <MenuBtn
            icon={ListIcon}
            label="Bullet list"
            onClick={() =>
              turnInto(() => editor.chain().focus().toggleBulletList().run())
            }
          />
          <MenuBtn
            icon={ListOrderedIcon}
            label="Numbered list"
            onClick={() =>
              turnInto(() => editor.chain().focus().toggleOrderedList().run())
            }
          />
          <MenuBtn
            icon={CheckSquareIcon}
            label="To-do list"
            onClick={() =>
              turnInto(() => editor.chain().focus().toggleTaskList().run())
            }
          />
          <MenuBtn
            icon={QuoteIcon}
            label="Quote"
            onClick={() =>
              turnInto(() => editor.chain().focus().toggleBlockquote().run())
            }
          />
          <MenuBtn
            icon={Code2Icon}
            label="Code block"
            onClick={() =>
              turnInto(() => editor.chain().focus().toggleCodeBlock().run())
            }
          />

          <div className="my-1 border-t border-hairline-soft" />

          <MenuBtn
            icon={ArrowUpIcon}
            label="Move up"
            disabled={
              index === 0 ||
              (index === 1 &&
                editor.state.doc.child(0).type.name === 'frontmatter')
            }
            onClick={() => moveBlock(-1)}
          />
          <MenuBtn
            icon={ArrowDownIcon}
            label="Move down"
            disabled={index >= childCount - 1}
            onClick={() => moveBlock(1)}
          />
          <MenuBtn icon={CopyIcon} label="Duplicate" onClick={duplicateBlock} />
          <MenuBtn
            icon={Trash2Icon}
            label="Delete"
            danger
            onClick={deleteBlock}
          />
        </div>
      )}
    </div>
  );
}

function MenuBtn({
  icon: Icon,
  label,
  disabled,
  danger,
  onClick,
}: {
  icon: typeof PilcrowIcon;
  label: string;
  disabled?: boolean;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={
        danger
          ? 'flex w-full cursor-pointer items-center gap-2 px-2.5 py-1 type-small text-danger-ink hover:bg-floor-hover disabled:opacity-40'
          : 'flex w-full cursor-pointer items-center gap-2 px-2.5 py-1 type-small text-ink hover:bg-floor-hover disabled:cursor-default disabled:opacity-35'
      }
    >
      <Icon size={13} className={danger ? '' : 'text-muted-ink'} />
      <span>{label}</span>
    </button>
  );
}
