import {NodeViewWrapper, type ReactNodeViewProps} from '@tiptap/react';
import {
  ChevronDownIcon,
  ChevronRightIcon,
  Code2Icon,
  FileTextIcon,
  ImageIcon,
  MessageSquareCodeIcon,
  PencilIcon,
  Trash2Icon,
} from 'lucide-react';
import {useContext, useMemo, useState} from 'react';

import {MarkdownImage} from '@/components/markdown-image';
import {isShortcut} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {DocEditorContext} from './doc-context';
import {renderSafeHtml} from './safe-html';

function insertParagraphAfterNode(
  editor: ReactNodeViewProps['editor'],
  getPos: ReactNodeViewProps['getPos'],
) {
  const pos = typeof getPos === 'function' ? getPos() : undefined;
  if (pos === undefined) return;
  const node = editor.state.doc.nodeAt(pos);
  if (!node) return;
  const after = pos + node.nodeSize;
  editor
    .chain()
    .focus()
    .insertContentAt(after, {type: 'paragraph'})
    .setTextSelection(after + 1)
    .run();
}

export function FrontmatterView({
  node,
  updateAttributes,
  editor,
  getPos,
  selected,
}: ReactNodeViewProps) {
  const [open, setOpen] = useState(false);
  const content = String(node.attrs.content ?? '');
  const lineCount = content ? content.split('\n').length : 0;

  return (
    <NodeViewWrapper
      className={cn(
        'my-2 rounded-[8px] border border-hairline-soft bg-surface-card/40 transition-colors',
        selected && 'ring-1 ring-accent',
      )}
      contentEditable={false}
    >
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left type-caption text-muted-ink hover:text-ink"
      >
        {open ? <ChevronDownIcon size={13} /> : <ChevronRightIcon size={13} />}
        <FileTextIcon size={12} className="text-muted-soft" />
        <span className="font-medium">Frontmatter</span>
        <span className="text-muted-soft">
          {lineCount} {lineCount === 1 ? 'field' : 'lines'}
        </span>
      </button>
      {open && (
        <div className="border-t border-hairline-soft px-3 py-2">
          <textarea
            value={content}
            rows={Math.max(2, Math.min(12, lineCount + 1))}
            spellCheck={false}
            onChange={e => updateAttributes({content: e.target.value})}
            onKeyDown={e => {
              if (e.key === 'Escape' || isShortcut('submit-field', e)) {
                e.preventDefault();
                insertParagraphAfterNode(editor, getPos);
              }
            }}
            className="block w-full resize-none bg-transparent font-mono text-[12px] leading-[1.6] text-ink outline-none"
          />
        </div>
      )}
    </NodeViewWrapper>
  );
}

/** An HTML comment, or a block of Markdown source (`rawMarkdown`), in a field of its own. */
export function SourceView({
  node,
  updateAttributes,
  deleteNode,
  editor,
  getPos,
  selected,
}: ReactNodeViewProps) {
  const content = String(node.attrs.content ?? '');
  const label = node.type.name === 'rawMarkdown' ? 'Markdown' : 'comment';
  const hasNewline = content.includes('\n');
  const [keepMultiline, setKeepMultiline] = useState(hasNewline);
  const isMultiline = hasNewline || keepMultiline;
  const lineCount = hasNewline ? content.split('\n').length : 1;

  if (isMultiline) {
    return (
      <NodeViewWrapper className="my-2" contentEditable={false}>
        <div
          className={cn(
            'rounded-[6px] border border-dashed border-hairline bg-surface-card/40 px-2.5 py-1.5 text-[12px] text-muted-soft transition-colors',
            selected && 'border-accent/60 ring-1 ring-accent/40',
          )}
        >
          <div className="mb-1 flex items-center gap-1.5">
            <MessageSquareCodeIcon size={12} className="shrink-0" />
            <span className="font-mono text-[11px] opacity-70">{label}</span>
            <button
              type="button"
              title={`Delete ${label}`}
              onClick={() => deleteNode()}
              className="ml-auto flex size-4 cursor-pointer items-center justify-center rounded text-muted-soft hover:text-ink"
            >
              <Trash2Icon size={11} />
            </button>
          </div>
          <textarea
            value={content}
            rows={Math.max(2, Math.min(10, lineCount))}
            spellCheck={false}
            placeholder={`${label === 'comment' ? 'HTML comment' : label}…`}
            onChange={e => {
              const next = e.target.value;
              if (next.includes('\n')) setKeepMultiline(true);
              updateAttributes({content: next});
            }}
            onBlur={() => {
              if (!content.includes('\n')) setKeepMultiline(false);
            }}
            onKeyDown={e => {
              if (e.key === 'Escape' || isShortcut('submit-field', e)) {
                e.preventDefault();
                insertParagraphAfterNode(editor, getPos);
              } else if (e.key === 'Backspace' && content === '') {
                e.preventDefault();
                deleteNode();
              }
            }}
            className="block w-full resize-none bg-transparent font-mono text-[12px] leading-[1.55] text-muted-ink outline-none focus:text-ink"
          />
        </div>
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper className="my-2" contentEditable={false}>
      <div
        className={cn(
          'inline-flex max-w-full items-center gap-1.5 rounded-[6px] border border-dashed border-hairline bg-surface-card/40 px-2.5 py-1 text-[12px] text-muted-soft transition-colors',
          selected && 'border-accent/60 ring-1 ring-accent/40',
        )}
      >
        <MessageSquareCodeIcon size={12} className="shrink-0" />
        <span className="shrink-0 font-mono text-[11px] opacity-70">
          {label}
        </span>
        <input
          type="text"
          value={content}
          placeholder={`${label === 'comment' ? 'HTML comment' : label}…`}
          size={Math.max(12, Math.min(64, content.length + 2))}
          onChange={e => updateAttributes({content: e.target.value})}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              insertParagraphAfterNode(editor, getPos);
            } else if (e.key === 'Backspace' && content === '') {
              e.preventDefault();
              deleteNode();
            }
          }}
          className="min-w-0 bg-transparent font-mono text-[12px] text-muted-ink outline-none focus:text-ink"
        />
        <button
          type="button"
          title={`Delete ${label}`}
          onClick={() => deleteNode()}
          className="ml-0.5 flex size-4 cursor-pointer items-center justify-center rounded text-muted-soft hover:text-ink"
        >
          <Trash2Icon size={11} />
        </button>
      </div>
    </NodeViewWrapper>
  );
}

export function InlineImageView({node, selected}: ReactNodeViewProps) {
  const {markdownBase} = useContext(DocEditorContext);
  const src = String(node.attrs.src ?? '');
  const alt = String(node.attrs.alt ?? '');
  const title = node.attrs.title ? String(node.attrs.title) : undefined;

  return (
    <NodeViewWrapper
      as="span"
      className={cn(
        'mx-0.5 inline-block align-middle',
        selected && 'rounded-[4px] ring-1 ring-accent/70',
      )}
      contentEditable={false}
    >
      <MarkdownImage
        src={src}
        alt={alt}
        title={title}
        base={markdownBase}
        className="my-0 inline-block max-h-[1.6em] w-auto rounded-[4px] border-0 bg-transparent align-middle shadow-none"
      />
    </NodeViewWrapper>
  );
}

export function RawHtmlView({
  node,
  updateAttributes,
  deleteNode,
  editor,
  getPos,
  selected,
}: ReactNodeViewProps) {
  const {markdownBase} = useContext(DocEditorContext);
  const [editing, setEditing] = useState(false);
  const content = String(node.attrs.content ?? '');
  const summary = content.replace(/\s+/g, ' ').slice(0, 72);
  const isSelected = selected && editor.isFocused;

  const rendered = useMemo(
    () => renderSafeHtml(content, markdownBase),
    [content, markdownBase],
  );

  // Fallback to compact pill when the HTML has no visible renderable content
  if (!rendered) {
    return (
      <NodeViewWrapper
        className={cn(
          'my-2 rounded-[8px] border border-hairline-soft bg-surface-card/35 transition-colors',
          isSelected && 'ring-1 ring-accent',
        )}
        contentEditable={false}
      >
        <div className="flex items-center gap-2 px-3 py-1.5 type-caption text-muted-ink">
          <Code2Icon size={12} className="shrink-0 text-muted-soft" />
          <span className="shrink-0 font-medium text-muted-soft">HTML</span>
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted-ink">
            {summary}
          </span>
          <button
            type="button"
            onClick={() => setEditing(e => !e)}
            className="cursor-pointer rounded px-1.5 py-0.5 text-[11px] text-muted-ink hover:bg-floor-hover hover:text-ink"
          >
            {editing ? 'Done' : 'Edit'}
          </button>
          <button
            type="button"
            title="Delete HTML block"
            onClick={() => deleteNode()}
            className="flex size-5 cursor-pointer items-center justify-center rounded text-muted-soft hover:bg-floor-hover hover:text-ink"
          >
            <Trash2Icon size={12} />
          </button>
        </div>
        {editing && (
          <div className="border-t border-hairline-soft px-3 py-2">
            <textarea
              value={content}
              rows={Math.max(2, Math.min(10, content.split('\n').length + 1))}
              spellCheck={false}
              onChange={e => updateAttributes({content: e.target.value})}
              onKeyDown={e => {
                if (e.key === 'Escape' || isShortcut('submit-field', e)) {
                  e.preventDefault();
                  setEditing(false);
                  insertParagraphAfterNode(editor, getPos);
                }
              }}
              className="block w-full resize-none bg-transparent font-mono text-[12px] leading-[1.6] text-ink outline-none"
            />
          </div>
        )}
      </NodeViewWrapper>
    );
  }

  return (
    <NodeViewWrapper
      className={cn(
        'group/html relative my-2 rounded-[8px] transition-shadow',
        isSelected && 'ring-1 ring-accent/70 ring-offset-4 ring-offset-surface',
      )}
      contentEditable={false}
    >
      <div
        className="loop-raw-html-body"
        onDoubleClick={() => setEditing(true)}
      >
        {rendered}
      </div>

      <div
        className={cn(
          'absolute top-1 right-1 flex items-center gap-0.5 rounded-[6px] border border-hairline bg-surface-card/90 p-0.5 opacity-0 shadow-(--shadow-sm) backdrop-blur-sm transition-opacity group-hover/html:opacity-100 [@media(hover:none)]:opacity-100',
          (isSelected || editing) && 'opacity-100',
        )}
      >
        <button
          type="button"
          title={editing ? 'Done editing HTML' : 'Edit HTML'}
          onClick={() => setEditing(e => !e)}
          className="flex h-6 cursor-pointer items-center gap-1 rounded-[4px] px-1.5 text-[11px] text-muted-ink hover:bg-floor-hover hover:text-ink"
        >
          {editing ? (
            'Done'
          ) : (
            <>
              <PencilIcon size={11} />
              <span>HTML</span>
            </>
          )}
        </button>
        <button
          type="button"
          title="Delete HTML block"
          onClick={() => deleteNode()}
          className="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-ink hover:bg-floor-hover hover:text-error-ink"
        >
          <Trash2Icon size={12} />
        </button>
      </div>

      {editing && (
        <div className="mt-2 rounded-[8px] border border-hairline bg-surface-card/50 px-3 py-2">
          <div className="mb-1 flex items-center gap-1.5 text-[11px] text-muted-soft">
            <Code2Icon size={11} />
            <span className="font-medium">HTML source</span>
          </div>
          <textarea
            value={content}
            autoFocus
            rows={Math.max(2, Math.min(10, content.split('\n').length + 1))}
            spellCheck={false}
            onChange={e => updateAttributes({content: e.target.value})}
            onKeyDown={e => {
              if (e.key === 'Escape' || isShortcut('submit-field', e)) {
                e.preventDefault();
                setEditing(false);
                insertParagraphAfterNode(editor, getPos);
              }
            }}
            className="block w-full resize-none bg-transparent font-mono text-[12px] leading-[1.6] text-ink outline-none"
          />
        </div>
      )}
    </NodeViewWrapper>
  );
}

export function WorkspaceImageView({
  node,
  updateAttributes,
  deleteNode,
  editor,
  getPos,
  selected,
}: ReactNodeViewProps) {
  const {markdownBase} = useContext(DocEditorContext);
  const src = String(node.attrs.src ?? '');
  const alt = String(node.attrs.alt ?? '');
  const [editingSrc, setEditingSrc] = useState(false);
  const [draftSrc, setDraftSrc] = useState(src);

  return (
    <NodeViewWrapper
      className={cn(
        'group/img relative my-3 rounded-[8px] transition-shadow',
        selected &&
          'ring-2 ring-accent/70 ring-offset-2 ring-offset-surface-soft',
      )}
      contentEditable={false}
    >
      <div className="relative inline-block max-w-full">
        <MarkdownImage
          src={src}
          alt={alt}
          base={markdownBase}
          className="my-0 max-h-[480px] object-contain"
        />
        <div className="absolute top-2 right-2 flex items-center gap-1 rounded-[6px] border border-hairline bg-surface-card/90 p-0.5 opacity-0 shadow-(--shadow-sm) backdrop-blur-sm transition-opacity group-hover/img:opacity-100 [@media(hover:none)]:opacity-100">
          <button
            type="button"
            title="Edit image source"
            onClick={() => {
              setDraftSrc(src);
              setEditingSrc(e => !e);
            }}
            className="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-ink hover:bg-floor-hover hover:text-ink"
          >
            <PencilIcon size={12} />
          </button>
          <button
            type="button"
            title="Remove image"
            onClick={() => deleteNode()}
            className="flex size-6 cursor-pointer items-center justify-center rounded-[4px] text-muted-ink hover:bg-floor-hover hover:text-error-ink"
          >
            <Trash2Icon size={12} />
          </button>
        </div>
      </div>

      {editingSrc && (
        <form
          onSubmit={e => {
            e.preventDefault();
            if (draftSrc.trim()) updateAttributes({src: draftSrc.trim()});
            setEditingSrc(false);
          }}
          className="mt-1.5 flex max-w-md items-center gap-1.5 rounded-[6px] border border-hairline bg-surface px-2 py-1"
        >
          <ImageIcon size={12} className="shrink-0 text-muted-soft" />
          <input
            type="text"
            value={draftSrc}
            onChange={e => setDraftSrc(e.target.value)}
            placeholder="Image URL or relative path…"
            className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-ink outline-none"
          />
          <button
            type="submit"
            className="cursor-pointer rounded bg-surface-card px-2 py-0.5 type-caption font-medium text-ink hover:bg-floor-hover"
          >
            Update
          </button>
        </form>
      )}

      <input
        dir="auto"
        type="text"
        value={alt}
        placeholder="Add a caption…"
        onChange={e => updateAttributes({alt: e.target.value})}
        onKeyDown={e => {
          if (e.key === 'Enter') {
            e.preventDefault();
            insertParagraphAfterNode(editor, getPos);
          }
        }}
        className="mt-1 block w-full bg-transparent type-caption text-muted-soft outline-none placeholder:text-muted-soft/50 focus:text-muted-ink"
      />
    </NodeViewWrapper>
  );
}
