import './composer-markdown.css';
import type {SkillInfo} from '@n8n-werk/protocol';
import Placeholder from '@tiptap/extension-placeholder';
import TaskItem from '@tiptap/extension-task-item';
import TaskList from '@tiptap/extension-task-list';
import {EditorState} from '@tiptap/pm/state';
import {
  type Editor,
  EditorContent,
  mergeAttributes,
  Node as TiptapNode,
  NodeViewWrapper,
  type ReactNodeViewProps,
  ReactNodeViewRenderer,
  useEditor,
} from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import {
  createContext,
  forwardRef,
  type MutableRefObject,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {linkChipClass, linkLabel} from '@/components/link-chips';
import {
  type Mention,
  MentionChip,
  MentionPicker,
  type MentionScope,
  useMentionResults,
} from '@/features/mentions';
import {mentionText} from '@/features/mentions/mention';
import {textDir} from '@/lib/bidi';
import {isSteppedSidebarRowFocused} from '@/lib/focus';
import {isShortcut} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {
  docToSegments,
  pastedTextToDoc,
  segmentsToDoc,
} from './composer-markdown-codec';
import {acceptsPromptSuggestion} from './prompt-suggestion';
import {
  type ImageRef,
  imageLabel,
  type Segment,
  segmentsToText,
} from './segments';
import {SkillPicker} from './skill-picker';
import {matchSkills} from './skill-search';

/** Clipboard type holding the copied segments, so image chips paste back as chips in the composer. */
const SEGMENTS_MIME = 'application/x-n8n-werk-segments';

/** A paste that is a single URL and nothing else becomes a chip; anything more stays plain text. */
const LONE_URL_RE = /^https?:\/\/[^\s<>"'`]+$/;

const NO_IMAGES: readonly ImageRef[] = [];

const BTW_COMMAND: SkillInfo = {
  name: 'btw',
  description:
    'Ask a quick side question about this conversation without interrupting the agent or saving to the transcript.',
  preview: '',
  scope: 'app',
  file: '',
  location: '',
};

/**
 * When a box that held the focus was last taken down. The app puts up another in its place as a thread changes state
 * (a new thread's first message moves the composer to the dock, under the thread's own key), and that one takes the
 * focus back so the user can go on typing.
 */
let focusTakenDownAt = -Infinity;
const CARRY_FOCUS_MS = 500;

export interface ComposerInputHandle {
  set(segments: Segment[], appendedImages?: readonly ImageRef[]): void;
  get(): Segment[];
  focus(): void;
  /** Puts a chip for each image where the caret is, or at the end when the box isn't being typed in. */
  insertImages(keys: string[]): void;
}

const ImagesContext = createContext<readonly ImageRef[]>(NO_IMAGES);

function ImageChipView({node}: ReactNodeViewProps) {
  const images = useContext(ImagesContext);
  const imageKey = String(node.attrs.imageKey ?? '');
  const idx = images.findIndex(i => i.key === imageKey);
  const img = idx >= 0 ? images[idx] : undefined;
  const label = idx >= 0 ? `Image ${idx + 1}` : 'Image';

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      dir="ltr"
      data-image-key={imageKey}
      className="mx-px inline cursor-default rounded-[6px] box-decoration-clone bg-ink/[0.06] py-px pr-1.5 pl-[3px] align-baseline text-ink transition-colors duration-(--duration-fast) select-none hover:bg-ink/10"
    >
      {img?.preview ? (
        <img
          src={img.preview}
          alt=""
          draggable={false}
          className="mr-1 inline-block size-[15px] -translate-y-px rounded-[3px] bg-ink/10 object-cover align-middle ring-1 ring-hairline"
        />
      ) : (
        <span className="mr-1 inline-block size-[15px] -translate-y-px rounded-[3px] bg-ink/10 align-middle ring-1 ring-hairline" />
      )}
      <span>{label}</span>
    </NodeViewWrapper>
  );
}

function LinkChipView({node, deleteNode}: ReactNodeViewProps) {
  const url = String(node.attrs.url ?? '');

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      dir="ltr"
      data-url={url}
      title={url}
      className={cn(linkChipClass.root, 'mx-px select-none')}
      onMouseDown={(e: React.MouseEvent) => {
        e.preventDefault();

        if ((e.target as HTMLElement).closest('[data-chip-remove]')) {
          deleteNode();
        } else {
          window.open(url, '_blank');
        }
      }}
    >
      <span className={linkChipClass.icon} aria-hidden="true">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71" />
          <path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71" />
        </svg>
      </span>
      <span className={linkChipClass.label}>{linkLabel(url)}</span>
      <span
        className={cn(
          linkChipClass.arrow,
          'group-hover/chip:hidden [@media(hover:none)]:hidden',
        )}
      >
        ↗
      </span>
      <span
        data-chip-remove=""
        title="Remove link"
        className="hidden size-[1.1em] shrink-0 items-center justify-center self-center rounded-full bg-info-soft text-[12px] leading-none hover:bg-info-ink/25 group-hover/chip:inline-flex [@media(hover:none)]:inline-flex"
      >
        ×
      </span>
    </NodeViewWrapper>
  );
}

function MentionChipView({node}: ReactNodeViewProps) {
  const mention: Mention = {
    kind: (node.attrs.kind as Mention['kind']) ?? 'file',
    target: String(node.attrs.target ?? ''),
    label: String(node.attrs.label ?? ''),
  };

  return (
    <NodeViewWrapper
      as="span"
      contentEditable={false}
      className="inline select-none"
    >
      <MentionChip m={mention} />
    </NodeViewWrapper>
  );
}

function createImageChipExtension(
  imagesRef: MutableRefObject<readonly ImageRef[]>,
) {
  return TiptapNode.create({
    name: 'imageChip',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: false,
    draggable: false,
    addAttributes() {
      return {
        imageKey: {
          default: '',
          parseHTML: el => el.getAttribute('data-image-key') ?? '',
          renderHTML: attrs => ({'data-image-key': attrs.imageKey}),
        },
      };
    },
    parseHTML() {
      return [{tag: 'span[data-image-key]'}];
    },
    renderHTML({HTMLAttributes}) {
      return ['span', mergeAttributes(HTMLAttributes)];
    },
    renderText({node}) {
      return imageLabel(imagesRef.current, String(node.attrs.imageKey ?? ''));
    },
    addNodeView() {
      return ReactNodeViewRenderer(ImageChipView, {as: 'span'});
    },
  });
}

function createLinkChipExtension() {
  return TiptapNode.create({
    name: 'linkChip',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: false,
    draggable: false,
    addAttributes() {
      return {
        url: {
          default: '',
          parseHTML: el => el.getAttribute('data-url') ?? '',
          renderHTML: attrs => ({'data-url': attrs.url}),
        },
      };
    },
    parseHTML() {
      return [{tag: 'span[data-url]'}];
    },
    renderHTML({HTMLAttributes}) {
      return ['span', mergeAttributes(HTMLAttributes)];
    },
    renderText({node}) {
      return String(node.attrs.url ?? '');
    },
    addNodeView() {
      return ReactNodeViewRenderer(LinkChipView, {as: 'span'});
    },
  });
}

function createMentionChipExtension() {
  return TiptapNode.create({
    name: 'mentionChip',
    group: 'inline',
    inline: true,
    atom: true,
    selectable: false,
    draggable: false,
    addAttributes() {
      return {
        kind: {
          default: 'file',
          parseHTML: el => el.getAttribute('data-mention-kind') ?? 'file',
          renderHTML: attrs => ({'data-mention-kind': attrs.kind}),
        },
        target: {
          default: '',
          parseHTML: el => el.getAttribute('data-mention-target') ?? '',
          renderHTML: attrs => ({'data-mention-target': attrs.target}),
        },
        label: {
          default: '',
          parseHTML: el => el.getAttribute('data-mention-label') ?? '',
          renderHTML: attrs => ({'data-mention-label': attrs.label}),
        },
      };
    },
    parseHTML() {
      return [{tag: 'span[data-mention-target]'}];
    },
    renderHTML({HTMLAttributes}) {
      return ['span', mergeAttributes(HTMLAttributes)];
    },
    renderText({node}) {
      return mentionText({
        kind: (node.attrs.kind as Mention['kind']) ?? 'file',
        target: String(node.attrs.target ?? ''),
        label: String(node.attrs.label ?? ''),
      });
    },
    addNodeView() {
      return ReactNodeViewRenderer(MentionChipView, {as: 'span'});
    },
  });
}

interface SlashMatch {
  char: '/' | '@';
  query: string;
  from: number;
  to: number;
}

/** Detects a `/query` or `@query` trigger immediately before a collapsed caret. */
function detectTrigger(
  editor: Editor,
  chars: {slash: boolean; at: boolean},
): SlashMatch | null {
  const {selection} = editor.state;
  if (!selection.empty) return null;
  const {$from} = selection;
  if ($from.parent.type.name === 'codeBlock') return null;

  const textBefore = $from.parent.textBetween(
    0,
    $from.parentOffset,
    '\uFFFC',
    '\uFFFC',
  );

  let i = textBefore.length - 1;

  while (i >= 0) {
    const ch = textBefore[i]!;
    if (/\s/.test(ch) || ch === '\uFFFC') break;

    if ((ch === '/' && chars.slash) || (ch === '@' && chars.at)) {
      const prev = i > 0 ? textBefore[i - 1]! : '';

      if (i === 0 || /\s/.test(prev) || prev === '\uFFFC') {
        const query = textBefore.slice(i + 1);
        const startPos = $from.pos - (textBefore.length - i);

        return {
          char: ch as '/' | '@',
          query,
          from: startPos,
          to: $from.pos,
        };
      }

      break;
    }

    i--;
  }

  return null;
}

/**
 * The composer's Markdown editor. Supports live Markdown syntax and shortcuts (`**bold**`, `*italic*`,
 * `` `code` ``, lists, blockquotes, code blocks, task lists) while preserving inline image, link, and `@` mention chips.
 */
export const ComposerInput = forwardRef<
  ComposerInputHandle,
  {
    initial: Segment[];
    disabled: boolean;
    placeholder: string;
    autoFocus?: boolean;
    onChange: (segments: Segment[]) => void;
    /** What Enter does; without it, Enter starts a new line like Shift+Enter. */
    onSubmit?: () => void;
    /** When true, Cmd/Ctrl+Enter submits and plain Enter inserts a newline. */
    submitWithMod?: boolean;
    /** Fill the available vertical space inside the focus-mode editor. */
    fill?: boolean;
    onPasteFiles: (files: FileList) => void;
    /** What a screen reader calls the box. */
    label?: string;
    /** Taller boxes for longer writing, e.g. a bot's job. */
    minLines?: 2 | 4;
    /** Offered in a picker when `/` is typed at the start of a word. */
    skills?: SkillInfo[];
    /** Whether `/btw` is offered in the `/` picker. */
    allowBtw?: boolean;
    /** Where the message is written, which decides what `@` offers; without it, `@` is plain text. */
    mentions?: MentionScope;
    /** The attached images, which image chips point at; a chip whose image goes is taken out. */
    images?: readonly ImageRef[];
    /**
     * The agent's guess at the next message, shown as the placeholder with a Tab badge after it; Tab, Right Arrow or
     * the badge puts it in the box without sending. Only given while the box is empty.
     */
    suggestion?: string | null;
  }
>(function ComposerInput(
  {
    initial,
    disabled,
    placeholder,
    autoFocus,
    onChange,
    onSubmit,
    submitWithMod = false,
    fill = false,
    onPasteFiles,
    skills,
    allowBtw = false,
    mentions,
    images = NO_IMAGES,
    label = 'Message',
    minLines = 2,
    suggestion = null,
  },
  ref,
) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const changedRef = useRef(onChange);
  changedRef.current = onChange;
  const onSubmitRef = useRef(onSubmit);
  onSubmitRef.current = onSubmit;
  const submitWithModRef = useRef(submitWithMod);
  submitWithModRef.current = submitWithMod;
  const onPasteFilesRef = useRef(onPasteFiles);
  onPasteFilesRef.current = onPasteFiles;
  const imagesRef = useRef<readonly ImageRef[]>(images);
  imagesRef.current = images;
  const suggestionRef = useRef(suggestion);
  suggestionRef.current = suggestion;
  const placeholderRef = useRef(placeholder);
  placeholderRef.current = placeholder;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const editorRef = useRef<Editor | null>(null);

  const [slash, setSlash] = useState<SlashMatch | null>(null);
  const [active, setActive] = useState(0);
  const dismissedRef = useRef<{from: number; char: '/' | '@'} | null>(null);

  const slashItems = useMemo(() => {
    const base = skills ?? [];
    if (!allowBtw) return base;
    if (base.some(s => s.name === 'btw')) return base;

    return [BTW_COMMAND, ...base];
  }, [skills, allowBtw]);

  const slashItemsRef = useRef(slashItems);
  slashItemsRef.current = slashItems;
  const hasMentionsRef = useRef(Boolean(mentions));
  hasMentionsRef.current = Boolean(mentions);

  const matches =
    slash?.char === '/' && slashItems.length > 0
      ? matchSkills(slashItems, slash.query)
      : [];

  const mentioned = useMentionResults(
    mentions,
    slash?.char === '@' ? slash.query : null,
  );

  const mentionRows = mentioned.sections.flatMap(s => s.rows);
  const count = slash?.char === '@' ? mentionRows.length : matches.length;
  const at = Math.max(0, Math.min(active, count - 1));

  const slashRef = useRef(slash);
  slashRef.current = slash;
  const countRef = useRef(count);
  countRef.current = count;
  const atRef = useRef(at);
  atRef.current = at;
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  const mentionRowsRef = useRef(mentionRows);
  mentionRowsRef.current = mentionRows;

  const updateTrigger = useCallback((ed: Editor) => {
    const chars = {
      slash: slashItemsRef.current.length > 0,
      at: hasMentionsRef.current,
    };

    const found = chars.slash || chars.at ? detectTrigger(ed, chars) : null;

    if (!found) {
      dismissedRef.current = null;
    }

    const shut =
      found &&
      dismissedRef.current?.from === found.from &&
      dismissedRef.current.char === found.char;

    const next = found && !shut ? found : null;

    setSlash(prev => {
      if (next?.query !== prev?.query || next?.char !== prev?.char) {
        setActive(0);
      }

      return next;
    });
  }, []);

  const pickSkill = useCallback((skill: SkillInfo) => {
    const ed = editorRef.current;
    const cur = slashRef.current;
    if (!ed || !cur) return;
    setSlash(null);
    ed.chain()
      .focus()
      .insertContentAt({from: cur.from, to: cur.to}, `/${skill.name} `)
      .run();
  }, []);

  const pickMention = useCallback((mention: Mention) => {
    const ed = editorRef.current;
    const cur = slashRef.current;
    if (!ed || !cur) return;
    setSlash(null);
    ed.chain()
      .focus()
      .insertContentAt({from: cur.from, to: cur.to}, [
        {
          type: 'mentionChip',
          attrs: {
            kind: mention.kind,
            target: mention.target,
            label: mention.label,
          },
        },
        {type: 'text', text: ' '},
      ])
      .run();
  }, []);

  const pickAt = useCallback(
    (i: number) => {
      if (slashRef.current?.char === '@') {
        const row = mentionRowsRef.current[i];
        if (row) pickMention(row.mention);
      } else {
        const skill = matchesRef.current[i];
        if (skill) pickSkill(skill);
      }
    },
    [pickMention, pickSkill],
  );

  const dismiss = useCallback(() => {
    if (slashRef.current) {
      dismissedRef.current = {
        from: slashRef.current.from,
        char: slashRef.current.char,
      };
    }

    setSlash(null);
  }, []);

  const acceptSuggestion = useCallback(() => {
    const ed = editorRef.current;
    const sug = suggestionRef.current;
    if (!ed || !sug || disabledRef.current) return;
    ed.view.dispatch(ed.state.tr.insertText(sug));
    ed.commands.focus();
  }, []);

  const extensions = useMemo(
    () => [
      StarterKit.configure({
        heading: {levels: [1, 2, 3]},
        dropcursor: false,
        gapcursor: false,
        // Skip StarterKit's trailing paragraph after editable blocks so lists/blockquotes/
        // headings/code blocks don't append a phantom blank line, while keeping it after
        // non-editable blocks like horizontalRule so users can keep typing below them.
        trailingNode: {
          notAfter: [
            'paragraph',
            'bulletList',
            'orderedList',
            'taskList',
            'blockquote',
            'heading',
            'codeBlock',
          ],
        },
      }),
      TaskList,
      TaskItem.configure({nested: true}),
      Placeholder.configure({
        placeholder: () => placeholderRef.current,
      }),
      createImageChipExtension(imagesRef),
      createLinkChipExtension(),
      createMentionChipExtension(),
    ],
    // Placeholder is kept in sync below; extensions stay stable across renders.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const editor = useEditor({
    extensions,
    content: segmentsToDoc(initial, images),
    editable: !disabled,
    editorProps: {
      attributes: {
        role: 'textbox',
        'aria-label': label,
        'aria-multiline': 'true',
        'aria-placeholder': placeholder,
        'aria-disabled': String(disabled),
        'data-composer-input': '',
        dir: suggestion ? (textDir(suggestion) ?? 'auto') : 'auto',
      },
      clipboardTextSerializer(slice) {
        const segs = docToSegments({
          type: 'doc',
          content: slice.content.toJSON() ?? [],
        });

        return segmentsToText(segs, imagesRef.current);
      },
      handleDrop(_view, event) {
        // Let file drops bubble to the composer's drop overlay.
        if (event.dataTransfer?.files?.length) return false;

        return false;
      },
      handlePaste(view, event) {
        const dt = event.clipboardData;
        if (!dt) return false;

        if (dt.files.length > 0) {
          event.preventDefault();
          onPasteFilesRef.current(dt.files);

          return true;
        }

        // Inside a code block, always insert clipboard text literally without interpreting
        // chips, URLs, or Markdown syntax.
        if (view.state.selection.$from.parent.type.name === 'codeBlock') {
          const codePlain = dt.getData('text/plain');

          if (codePlain) {
            event.preventDefault();
            view.dispatch(view.state.tr.insertText(codePlain));

            return true;
          }

          return false;
        }

        const rawSegments = dt.getData(SEGMENTS_MIME);
        const plain = dt.getData('text/plain');

        if (rawSegments && plain) {
          try {
            const parsed = JSON.parse(rawSegments) as Array<
              Segment | {image: string; label?: string}
            >;

            if (Array.isArray(parsed)) {
              event.preventDefault();
              const resolved: Segment[] = parsed.map(s => {
                if (typeof s !== 'string' && 'image' in s) {
                  const attached = imagesRef.current.some(
                    i => i.key === s.image,
                  );

                  if (!attached) return 'label' in s && s.label ? s.label : '';
                }

                return s as Segment;
              });

              const ed = editorRef.current;

              if (ed) {
                const doc = segmentsToDoc(resolved, imagesRef.current);
                const blocks = doc.content ?? [];

                if (blocks.length === 1 && blocks[0]?.type === 'paragraph') {
                  ed.chain()
                    .focus()
                    .insertContent(blocks[0].content ?? [])
                    .run();
                } else {
                  ed.chain().focus().insertContent(blocks).run();
                }
              }

              return true;
            }
          } catch {
            // Fall through to HTML/plain paste.
          }
        }

        const trimmed = plain.trim();

        if (trimmed && LONE_URL_RE.test(trimmed)) {
          event.preventDefault();
          editorRef.current
            ?.chain()
            .focus()
            .insertContent([
              {type: 'linkChip', attrs: {url: trimmed}},
              {type: 'text', text: ' '},
            ])
            .run();

          return true;
        }

        const html = dt.getData('text/html');

        if (html && html.includes('data-image-key=')) {
          // Let ProseMirror parse the HTML (our ImageChipNode.parseHTML handles span[data-image-key]).
          return false;
        }

        // Plain text / Markdown paste (including copies from rendered user messages):
        // parse Markdown structure, [@label](target) mentions, [Image n] chips, and bare URLs.
        if (plain && !html) {
          event.preventDefault();
          const ed = editorRef.current;

          if (ed) {
            const doc = pastedTextToDoc(plain, imagesRef.current);
            const blocks = doc.content ?? [];

            if (blocks.length === 1 && blocks[0]?.type === 'paragraph') {
              ed.chain()
                .focus()
                .insertContent(blocks[0].content ?? [])
                .run();
            } else if (blocks.length > 0) {
              ed.chain().focus().insertContent(blocks).run();
            }
          }

          return true;
        }

        return false;
      },
      handleKeyDown(view, event) {
        if (event.isComposing) return false;

        if (isShortcut('composer-undo', event)) {
          event.preventDefault();
          editorRef.current?.commands.undo();

          return true;
        }

        if (isShortcut('composer-redo', event)) {
          event.preventDefault();
          editorRef.current?.commands.redo();

          return true;
        }

        // Picker navigation takes priority while `/` or `@` popup is open.
        if (slashRef.current) {
          const total = countRef.current;

          if (
            (event.key === 'ArrowDown' || event.key === 'ArrowUp') &&
            total > 0
          ) {
            event.preventDefault();
            const step = event.key === 'ArrowDown' ? 1 : -1;
            setActive((atRef.current + step + total) % total);

            return true;
          }

          if ((event.key === 'Enter' || event.key === 'Tab') && total > 0) {
            event.preventDefault();
            pickAt(atRef.current);

            return true;
          }

          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            dismiss();

            return true;
          }
        }

        // Prompt suggestion acceptance (when empty and suggestion is visible).
        const sug = suggestionRef.current;

        if (sug && editorRef.current) {
          const empty = editorRef.current.isEmpty;

          if (
            acceptsPromptSuggestion(event, {
              suggestion: sug,
              empty,
              pickerOpen: Boolean(slashRef.current && countRef.current),
            })
          ) {
            event.preventDefault();
            acceptSuggestion();

            return true;
          }
        }

        // Tab / Shift+Tab indents and outdents lists (and never jumps focus out of the list).
        if (
          event.key === 'Tab' &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey
        ) {
          const ed = editorRef.current;

          if (ed) {
            if (ed.isActive('taskItem')) {
              event.preventDefault();
              if (event.shiftKey) ed.commands.liftListItem('taskItem');
              else ed.commands.sinkListItem('taskItem');

              return true;
            }

            if (ed.isActive('listItem')) {
              event.preventDefault();
              if (event.shiftKey) ed.commands.liftListItem('listItem');
              else ed.commands.sinkListItem('listItem');

              return true;
            }

            if (view.state.selection.$from.parent.type.name === 'codeBlock') {
              event.preventDefault();

              if (!event.shiftKey) {
                view.dispatch(view.state.tr.insertText('  '));
              }

              return true;
            }
          }
        }

        // Send shortcut (`Enter` by default, or `Cmd/Ctrl+Enter` when `submitWithMod`).
        const submit = onSubmitRef.current;

        if (
          submit &&
          isShortcut('send-message', event, {
            sendKey: submitWithModRef.current ? 'mod-enter' : 'enter',
          })
        ) {
          event.preventDefault();
          if (!event.repeat) submit();

          return true;
        }

        // In Enter-to-send mode, Shift+Enter creates real blocks / list items / code newlines
        // so Markdown block input rules (`- `, `1. `, `> `, `# `, ```) work on new lines.
        if (
          submit &&
          !submitWithModRef.current &&
          event.key === 'Enter' &&
          event.shiftKey &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.altKey
        ) {
          const ed = editorRef.current;

          if (ed) {
            event.preventDefault();
            const {$from} = view.state.selection;
            const parentEmpty = $from.parent.content.size === 0;

            if ($from.parent.type.name === 'codeBlock') {
              ed.commands.newlineInCode();

              return true;
            }

            if (ed.isActive('taskItem')) {
              if (parentEmpty) ed.commands.liftListItem('taskItem');
              else ed.commands.splitListItem('taskItem');

              return true;
            }

            if (ed.isActive('listItem')) {
              if (parentEmpty) ed.commands.liftListItem('listItem');
              else ed.commands.splitListItem('listItem');

              return true;
            }

            if (ed.isActive('blockquote') && parentEmpty) {
              ed.commands.lift('blockquote');

              return true;
            }

            ed.commands.splitBlock();

            return true;
          }
        }

        return false;
      },
    },
    onUpdate({editor: ed}) {
      // Prune any imageChip restored by undo/redo whose attachment was already removed.
      const valid = new Set(imagesRef.current.map(i => i.key));
      const removals: Array<{from: number; to: number}> = [];

      ed.state.doc.descendants((node, pos) => {
        if (
          node.type.name === 'imageChip' &&
          !valid.has(String(node.attrs.imageKey ?? ''))
        ) {
          removals.push({from: pos, to: pos + node.nodeSize});
        }
      });

      if (removals.length) {
        const tr = ed.state.tr.setMeta('addToHistory', false);

        for (let i = removals.length - 1; i >= 0; i--) {
          const r = removals[i]!;
          tr.delete(r.from, r.to);
        }

        ed.view.dispatch(tr);

        return;
      }

      changedRef.current(docToSegments(ed.getJSON()));
      updateTrigger(ed);
    },
    onSelectionUpdate({editor: ed}) {
      updateTrigger(ed);
    },
    onBlur() {
      setSlash(null);
    },
  });

  editorRef.current = editor;

  // Keep editable state and dynamic placeholder/ARIA attributes synchronized.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    editor.setEditable(!disabled);
  }, [editor, disabled]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    dom.setAttribute('aria-label', label);
    dom.setAttribute('aria-placeholder', placeholder);
    dom.setAttribute('aria-disabled', String(disabled));
    dom.setAttribute(
      'dir',
      suggestion ? (textDir(suggestion) ?? 'auto') : 'auto',
    );

    // Force ProseMirror's Placeholder decoration to re-read placeholderRef.current.
    editor.view.dispatch(editor.state.tr.setMeta('placeholder-update', true));
  }, [editor, label, placeholder, disabled, suggestion]);

  // Auto-focus and carry focus across composer remounts (e.g. new thread moving to dock).
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;

    if (
      !disabled &&
      !isSteppedSidebarRowFocused() &&
      (autoFocus || performance.now() - focusTakenDownAt < CARRY_FOCUS_MS)
    ) {
      editor.commands.focus('end');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor]);

  useLayoutEffect(() => {
    return () => {
      const dom = editorRef.current?.view?.dom;

      if (
        dom &&
        (document.activeElement === dom || dom.contains(document.activeElement))
      ) {
        focusTakenDownAt = performance.now();
      }
    };
  }, []);

  // Remove any imageChip whose attachment was removed from the strip.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const valid = new Set(images.map(i => i.key));
    const removals: Array<{from: number; to: number}> = [];

    editor.state.doc.descendants((node, pos) => {
      if (
        node.type.name === 'imageChip' &&
        !valid.has(String(node.attrs.imageKey ?? ''))
      ) {
        removals.push({from: pos, to: pos + node.nodeSize});
      }
    });

    if (!removals.length) return;
    const tr = editor.state.tr.setMeta('addToHistory', false);

    for (let i = removals.length - 1; i >= 0; i--) {
      const r = removals[i]!;
      tr.delete(r.from, r.to);
    }

    editor.view.dispatch(tr);
    changedRef.current(docToSegments(editor.getJSON()));
  }, [editor, images]);

  useImperativeHandle(
    ref,
    () => ({
      set(segments, appendedImages) {
        const ed = editorRef.current;
        if (!ed || ed.isDestroyed) return;
        // Replace ProseMirror state to start a fresh undo history (so Undo cannot restore
        // a cleared/sent message or stale draft).
        const activeImages = appendedImages?.length
          ? [...imagesRef.current, ...appendedImages]
          : imagesRef.current;

        const nextDoc = ed.schema.nodeFromJSON(
          segmentsToDoc(segments, activeImages),
        );

        ed.view.updateState(
          EditorState.create({
            doc: nextDoc,
            plugins: ed.state.plugins,
          }),
        );

        dismissedRef.current = null;
        changedRef.current(docToSegments(ed.getJSON()));
        setSlash(null);
      },
      get() {
        const ed = editorRef.current;
        if (!ed || ed.isDestroyed) return [];

        return docToSegments(ed.getJSON());
      },
      focus() {
        editorRef.current?.commands.focus();
      },
      insertImages(keys) {
        const ed = editorRef.current;
        if (!ed || ed.isDestroyed || !keys.length) return;
        const nodes: Array<{
          type: string;
          text?: string;
          attrs?: Record<string, unknown>;
        }> = [];

        if (!ed.isFocused) {
          ed.commands.focus('end');
        }

        const {$from} = ed.state.selection;
        const textBefore = $from.parent.textBetween(
          0,
          $from.parentOffset,
          '\uFFFC',
          '\uFFFC',
        );

        if (textBefore && !/\s$/.test(textBefore)) {
          nodes.push({type: 'text', text: ' '});
        }

        for (const key of keys) {
          nodes.push(
            {type: 'imageChip', attrs: {imageKey: key}},
            {type: 'text', text: ' '},
          );
        }

        ed.chain().focus().insertContent(nodes).run();
      },
    }),
    [],
  );

  // Copy handler to also attach SEGMENTS_MIME alongside ProseMirror's text/plain & text/html.
  const handleCopy = useCallback((e: React.ClipboardEvent<HTMLDivElement>) => {
    const ed = editorRef.current;
    if (!ed || ed.isDestroyed || ed.state.selection.empty) return;
    const slice = ed.state.selection.content();
    const segs = docToSegments({
      type: 'doc',
      content: slice.content.toJSON() ?? [],
    });

    if (!segs.length) return;

    e.clipboardData.setData(
      SEGMENTS_MIME,
      JSON.stringify(
        segs.map(s =>
          typeof s !== 'string' && 'image' in s
            ? {...s, label: imageLabel(imagesRef.current, s.image)}
            : s,
        ),
      ),
    );
  }, []);

  const pickerAnchor = useMemo(() => {
    if (!fill) return wrapperRef.current?.parentElement ?? null;
    if (!slash || !editor || editor.isDestroyed) return wrapperRef.current;

    return {
      getBoundingClientRect: () => {
        try {
          const coords = editor.view.coordsAtPos(slash.from);

          return new DOMRect(
            coords.left,
            coords.top,
            Math.max(1, coords.right - coords.left),
            Math.max(20, coords.bottom - coords.top),
          );
        } catch {
          const box = wrapperRef.current?.getBoundingClientRect();

          return box
            ? new DOMRect(box.left, box.top, 0, 24)
            : new DOMRect(0, 0, 0, 0);
        }
      },
    };
  }, [fill, slash, editor]);

  const pickerSide = fill ? 'bottom' : 'top';

  return (
    <ImagesContext.Provider value={images}>
      {mentions && slash?.char === '@' && (
        <MentionPicker
          anchor={pickerAnchor}
          side={pickerSide}
          sections={mentioned.sections}
          searching={mentioned.searching}
          active={at}
          onActive={setActive}
          onPick={pickMention}
          onDismiss={dismiss}
        />
      )}
      {slashItems.length > 0 && slash?.char === '/' && (
        <SkillPicker
          anchor={pickerAnchor}
          side={pickerSide}
          skills={slashItems}
          matches={matches}
          active={at}
          onActive={setActive}
          onPick={pickSkill}
          onDismiss={dismiss}
        />
      )}
      <div
        ref={wrapperRef}
        onCopy={handleCopy}
        className={cn(
          'werk-md-composer relative',
          fill && 'flex min-h-0 flex-1 flex-col',
        )}
      >
        <EditorContent
          editor={editor}
          className={cn(
            'py-1 text-ink outline-none',
            fill
              ? 'min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable] text-[14px]/[1.55] max-md:text-[16px]/[1.55] [&>.ProseMirror]:min-h-full'
              : cn(
                  'max-h-[min(40vh,calc(12lh+0.5rem))] overflow-y-auto [scrollbar-gutter:stable] text-[14px]/[1.5] max-md:text-[16px]/[1.45]',
                  minLines === 4
                    ? 'min-h-[calc(4lh+0.5rem)] [&>.ProseMirror]:min-h-[4lh]'
                    : 'min-h-[calc(2lh+0.5rem)] [&>.ProseMirror]:min-h-[2lh]',
                ),
            disabled && 'cursor-not-allowed opacity-50',
          )}
        />
        {suggestion && (
          <div
            aria-hidden
            dir="auto"
            data-prompt-suggestion=""
            className={cn(
              'pointer-events-none absolute inset-x-0 top-0 max-h-full overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable] py-1 whitespace-pre-wrap wrap-break-word [unicode-bidi:plaintext]',
              fill
                ? 'text-[14px]/[1.55] max-md:text-[16px]/[1.55]'
                : 'text-[14px]/[1.5] max-md:text-[16px]/[1.45]',
            )}
          >
            <span className="invisible">{suggestion}</span>
            <button
              type="button"
              tabIndex={-1}
              title="Use this suggestion (Tab)"
              data-prompt-suggestion-accept=""
              className="pointer-events-auto ms-1.5 cursor-pointer rounded-[3px] border border-hairline-soft bg-surface-card px-1 py-px align-[1px] font-mono text-[10px] leading-3.5 font-normal text-muted-soft hover:text-ink"
              onMouseDown={e => e.preventDefault()}
              onClick={acceptSuggestion}
            >
              Tab
            </button>
          </div>
        )}
      </div>
    </ImagesContext.Provider>
  );
});
