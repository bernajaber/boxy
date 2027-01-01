import './doc-editor.css';
import Placeholder from '@tiptap/extension-placeholder';
import {TableKit} from '@tiptap/extension-table';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import {EditorContent, useEditor} from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {ImageIcon, UploadIcon} from 'lucide-react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

import type {MarkdownBase} from '@/components/file-paths';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {host} from '@/lib/host';
import {isShortcut} from '@/lib/shortcuts';

import {BlockGutter} from './block-gutter';
import {BubbleBar} from './bubble-bar';
import {CodeBlockHighlight} from './code-highlight';
import {
  AlignedTableCell,
  AlignedTableHeader,
  DocEditorContext,
  FrontmatterNode,
  HtmlCommentNode,
  InlineImageNode,
  KbdMark,
  MarkdownKeymap,
  RawHtmlNode,
  RawMarkdownNode,
  SubscriptMark,
  SuperscriptMark,
  WorkspaceImageNode,
} from './extensions';
import {
  blockStructuralKey,
  type MarkdownDocumentSource,
  parseMarkdownWithSource,
  serializeDocToMarkdown,
} from './markdown-codec';
import {MermaidCodeBlock} from './mermaid-code-block';
import {OutlineMinimap} from './outline-minimap';
import {SlashMenu, type SlashState} from './slash-menu';

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'image/avif': '.avif',
};

function sanitizeAssetStem(name: string): string {
  const withoutExt = name.replace(/\.[^.]+$/, '');
  const cleaned = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9-_]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);

  return cleaned || `image-${Date.now().toString(36)}`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();

    reader.onload = () => {
      const result = String(reader.result ?? '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };

    reader.onerror = () =>
      reject(reader.error ?? new Error('Failed to read image'));

    reader.readAsDataURL(file);
  });
}

function assetTargetFor(docPath: string, filename: string): string {
  const slash = docPath.lastIndexOf('/');
  const dir = slash >= 0 ? docPath.slice(0, slash) : '';

  return dir ? `${dir}/assets/${filename}` : `assets/${filename}`;
}

export function DocEditor({
  path,
  value,
  markdownBase,
  showOutline = true,
  autoFocus = false,
  onChange,
  onSave,
}: {
  /** Project-relative path of the Markdown file (same as tab.path), used to place pasted/dropped assets. */
  path: string;
  value: string;
  markdownBase?: MarkdownBase;
  showOutline?: boolean;
  autoFocus?: boolean;
  onChange: (nextMarkdown: string) => void;
  onSave: () => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastEmitted = useRef(value);
  const suppressUpdate = useRef(false);

  const [slash, setSlash] = useState<SlashState | null>(null);
  const [imageDialogOpen, setImageDialogOpen] = useState(false);
  const [imageUrl, setImageUrl] = useState('');
  const [imageAlt, setImageAlt] = useState('');
  const [imageError, setImageError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);

  const [initial] = useState(() => parseMarkdownWithSource(value));
  const sourceRef = useRef<MarkdownDocumentSource>(initial.source);

  const syncSourceCanonicals = useCallback(
    (
      docContent: ReturnType<typeof parseMarkdownWithSource>['doc']['content'],
    ) => {
      const blocks = sourceRef.current.blocks;
      if (!docContent || docContent.length !== blocks.length) return;

      for (let i = 0; i < blocks.length; i++) {
        blocks[i]!.canonical = blockStructuralKey(docContent[i]!);
      }
    },
    [],
  );

  const uploadAndInsertImage = useCallback(
    async (file: File, insertPos?: number) => {
      const ext =
        MIME_TO_EXT[file.type] ??
        (/\.(png|jpe?g|gif|webp|svg|avif)$/i
          .exec(file.name)?.[0]
          ?.toLowerCase() ||
          '.png');

      const stem = sanitizeAssetStem(file.name || 'image');
      const filename = `${stem}${ext}`;
      const targetPath = assetTargetFor(path, filename);

      setUploading(true);
      setImageError(null);

      try {
        const base64 = await readFileAsBase64(file);
        const saved = await host.saveFileAsset(targetPath, base64);
        const savedName = saved.relative.split('/').pop() ?? filename;
        const markdownSrc = `./assets/${savedName}`;
        const alt = file.name ? file.name.replace(/\.[^.]+$/, '') : '';

        return {src: markdownSrc, alt, insertPos};
      } catch (err) {
        setImageError((err as Error).message || 'Could not save image.');

        return null;
      } finally {
        setUploading(false);
      }
    },
    [path],
  );

  const editor = useEditor({
    extensions: [
      StarterKit.configure({
        paragraph: {HTMLAttributes: {dir: 'auto'}},
        heading: {levels: [1, 2, 3, 4, 5, 6], HTMLAttributes: {dir: 'auto'}},
        code: {HTMLAttributes: {dir: 'ltr'}},
        codeBlock: false,
        link: {
          openOnClick: false,
          autolink: true,
        },
      }),
      MermaidCodeBlock.configure({HTMLAttributes: {dir: 'ltr'}}),
      TaskList,
      TaskItem.configure({nested: true}),
      TableKit.configure({
        table: {resizable: false},
        tableHeader: false,
        tableCell: false,
      }),
      AlignedTableHeader,
      AlignedTableCell,
      SubscriptMark,
      SuperscriptMark,
      KbdMark,
      WorkspaceImageNode,
      InlineImageNode,
      FrontmatterNode,
      HtmlCommentNode,
      RawHtmlNode,
      RawMarkdownNode,
      Placeholder.configure({
        placeholder: ({node}) =>
          node.type.name === 'heading'
            ? `Heading ${String(node.attrs.level ?? 1)}`
            : "Type '/' for commands…",
        showOnlyCurrent: true,
      }),
      MarkdownKeymap,
      CodeBlockHighlight,
    ],
    content: initial.doc,
    autofocus: autoFocus ? 'end' : false,
    onCreate: ({editor: ed}) => {
      syncSourceCanonicals(ed.getJSON().content);
    },
    editorProps: {
      handleKeyDown: (_view, event) => {
        if (isShortcut('save-file', event)) {
          event.preventDefault();
          onSave();

          return true;
        }

        return false;
      },
      handlePaste: (view, event) => {
        const items = event.clipboardData?.items;
        if (!items) return false;
        const imageItem = Array.from(items).find(item =>
          item.type.startsWith('image/'),
        );

        if (!imageItem) return false;
        const file = imageItem.getAsFile();
        if (!file) return false;
        event.preventDefault();
        void uploadAndInsertImage(file).then(res => {
          if (!res) return;
          const {state} = view;
          const node = state.schema.nodes.image?.create({
            src: res.src,
            alt: res.alt,
          });

          if (!node) return;
          view.dispatch(state.tr.replaceSelectionWith(node).scrollIntoView());
        });

        return true;
      },
      handleDrop: (view, event, _slice, moved) => {
        if (moved) return false;
        const files = event.dataTransfer?.files;
        if (!files || files.length === 0) return false;
        const imageFile = Array.from(files).find(f =>
          f.type.startsWith('image/'),
        );

        if (!imageFile) return false;
        event.preventDefault();
        const dropPos = view.posAtCoords({
          left: event.clientX,
          top: event.clientY,
        })?.pos;

        void uploadAndInsertImage(imageFile, dropPos).then(res => {
          if (!res) return;
          const {state} = view;
          const node = state.schema.nodes.image?.create({
            src: res.src,
            alt: res.alt,
          });

          if (!node) return;
          const pos = res.insertPos ?? state.selection.from;
          view.dispatch(state.tr.insert(pos, node).scrollIntoView());
        });

        return true;
      },
    },
    onUpdate: ({editor: ed}) => {
      if (suppressUpdate.current) return;
      const md = serializeDocToMarkdown(ed.getJSON(), sourceRef.current);

      if (md !== lastEmitted.current) {
        lastEmitted.current = md;
        onChange(md);
      }
    },
  });

  // Sync external edits (from Split/Source pane, Revert, or Agent update) without cursor thrash
  useEffect(() => {
    if (!editor) return;
    if (value === lastEmitted.current) return;
    lastEmitted.current = value;
    const parsed = parseMarkdownWithSource(value, sourceRef.current);
    sourceRef.current = parsed.source;
    suppressUpdate.current = true;
    editor.commands.setContent(parsed.doc, {emitUpdate: false});
    syncSourceCanonicals(editor.getJSON().content);
    suppressUpdate.current = false;
  }, [editor, syncSourceCanonicals, value]);

  // Detect "/" slash trigger in the current text block
  useEffect(() => {
    if (!editor) return;

    const checkSlash = () => {
      const {state, view} = editor;
      const {selection} = state;

      if (!selection.empty || editor.isActive('codeBlock')) {
        setSlash(null);

        return;
      }

      const {$from} = selection;

      if (
        $from.parent.type.name !== 'paragraph' &&
        $from.parent.type.name !== 'heading'
      ) {
        setSlash(null);

        return;
      }

      const textBefore = $from.parent.textBetween(
        0,
        $from.parentOffset,
        '\n',
        '\0',
      );

      const match = /(?:^|\s)\/([^\s]*)$/.exec(textBefore);

      if (!match) {
        setSlash(null);

        return;
      }

      const query = match[1] ?? '';
      const from = $from.pos - query.length - 1;
      const to = $from.pos;
      const container = containerRef.current;
      if (!container) return;
      const coords = view.coordsAtPos($from.pos);
      const rect = container.getBoundingClientRect();
      setSlash({
        query,
        range: {from, to},
        top: coords.bottom - rect.top + 6,
        left: Math.max(24, Math.min(rect.width - 272, coords.left - rect.left)),
      });
    };

    editor.on('update', checkSlash);
    editor.on('selectionUpdate', checkSlash);

    return () => {
      editor.off('update', checkSlash);
      editor.off('selectionUpdate', checkSlash);
    };
  }, [editor]);

  const openImagePicker = useCallback(() => {
    setImageUrl('');
    setImageAlt('');
    setImageError(null);
    setImageDialogOpen(true);
  }, []);

  const insertImageUrl = () => {
    const src = imageUrl.trim();
    if (!src || !editor) return;
    editor.chain().focus().setImage({src, alt: imageAlt.trim()}).run();

    setImageDialogOpen(false);
  };

  const handleFileChosen = async (file: File | undefined) => {
    if (!file || !editor) return;
    const res = await uploadAndInsertImage(file);
    if (!res) return;
    editor
      .chain()
      .focus()
      .setImage({src: res.src, alt: imageAlt.trim() || res.alt})
      .run();

    setImageDialogOpen(false);
  };

  const ctxValue = useMemo(() => ({markdownBase}), [markdownBase]);

  return (
    <DocEditorContext.Provider value={ctxValue}>
      <div className="loop-doc-editor relative size-full overflow-y-auto">
        {editor && showOutline && <OutlineMinimap editor={editor} />}

        <div
          ref={containerRef}
          onMouseDown={e => {
            // Clicking empty canvas below the last block focuses the end of the document
            if (e.target === e.currentTarget && editor) {
              e.preventDefault();
              editor.commands.focus('end');
            }
          }}
          className="relative mx-auto min-h-full max-w-3xl px-12 pt-5 pb-32 sm:px-16"
        >
          {editor && (
            <BlockGutter
              editor={editor}
              containerRef={containerRef}
              onAddBelow={(afterPos, coords) => {
                editor
                  .chain()
                  .focus()
                  .insertContentAt(afterPos, {type: 'paragraph'})
                  .setTextSelection(afterPos + 1)
                  .run();

                setSlash({
                  query: '',
                  range: null,
                  top: coords.top,
                  left: coords.left,
                });
              }}
            />
          )}

          <EditorContent editor={editor} />

          {editor && <BubbleBar editor={editor} containerRef={containerRef} />}

          {editor && slash && (
            <SlashMenu
              editor={editor}
              state={slash}
              onClose={() => setSlash(null)}
              onOpenImagePicker={openImagePicker}
            />
          )}
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,image/avif"
          className="hidden"
          onChange={e => {
            void handleFileChosen(e.target.files?.[0]);
            e.target.value = '';
          }}
        />

        <Dialog open={imageDialogOpen} onOpenChange={setImageDialogOpen}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Insert image</DialogTitle>
              <DialogDescription>
                Upload an image into{' '}
                <code className="font-mono">./assets/</code> or link a URL or
                workspace path.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="w-full justify-center gap-2"
              >
                <UploadIcon size={14} />
                {uploading
                  ? 'Saving image…'
                  : 'Choose image file from computer'}
              </Button>
              <div className="flex items-center gap-2 text-[11px] text-muted-soft">
                <span className="h-px flex-1 bg-hairline-soft" />
                <span>or paste URL / path</span>
                <span className="h-px flex-1 bg-hairline-soft" />
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-2 rounded-[6px] border border-hairline bg-surface px-2.5 py-1.5">
                  <ImageIcon size={13} className="shrink-0 text-muted-soft" />
                  <input
                    type="text"
                    value={imageUrl}
                    onChange={e => setImageUrl(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        insertImageUrl();
                      }
                    }}
                    placeholder="https://… or ./assets/screenshot.png"
                    className="min-w-0 flex-1 bg-transparent font-mono text-[12px] text-ink outline-none"
                  />
                </div>
                <input
                  dir="auto"
                  type="text"
                  value={imageAlt}
                  onChange={e => setImageAlt(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      insertImageUrl();
                    }
                  }}
                  placeholder="Caption / alt text (optional)"
                  className="w-full rounded-[6px] border border-hairline bg-surface px-2.5 py-1.5 type-small text-ink outline-none"
                />
              </div>
              {imageError && (
                <p className="type-caption text-error-ink">{imageError}</p>
              )}
            </div>
            <DialogFooter>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setImageDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button
                size="sm"
                disabled={!imageUrl.trim() || uploading}
                onClick={insertImageUrl}
              >
                Insert
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </DocEditorContext.Provider>
  );
}
