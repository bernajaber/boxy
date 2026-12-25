import './file-editor.css';
import {useEffect, useRef, useLayoutEffect} from 'react';

import {offerSelection} from '@/features/comments/offer';
import {
  getActiveEditorSelection,
  setActiveEditorSelection,
} from '@/features/voice/active-selection';
import {describeQuote} from '@/lib/comments-message';
import {hasFocusProtectedOverlay} from '@/lib/focus';
import {IS_MAC} from '@/lib/platform';

import {type ShortcutId, shortcutChords} from '../../../../shared/shortcuts';
import {codeEditorOptions} from './code-theme';
import {EDITOR_OPTIONS} from './editor-options';
import {languageFor, monaco} from './monaco';

/** The read-only viewers' setup with editing on, and what an editor filling a tab needs: a cursor line, scrolling. */
/**
 * A shortcut from the table as a Monaco keybinding: the platform's Cmd (Ctrl elsewhere) is Monaco's CtrlCmd. Monaco
 * matches the key by its position, so the chord must name its key by `codes`.
 */
function monacoKeys(id: ShortcutId): number {
  const chord = shortcutChords(id, {mac: IS_MAC})[0];
  const code = chord?.codes?.[0] as keyof typeof monaco.KeyCode | undefined;
  if (!chord || !code) throw new Error(`No Monaco keys for shortcut ${id}`);
  const mods: Record<string, number> = {
    [IS_MAC ? 'meta' : 'ctrl']: monaco.KeyMod.CtrlCmd,
    [IS_MAC ? 'ctrl' : 'meta']: monaco.KeyMod.WinCtrl,
    shift: monaco.KeyMod.Shift,
    alt: monaco.KeyMod.Alt,
  };

  return chord.mods.reduce(
    (keys, mod) => keys | (mods[mod] ?? 0),
    monaco.KeyCode[code],
  );
}

const EDITING: monaco.editor.IEditorOptions = {
  ...EDITOR_OPTIONS,
  readOnly: false,
  domReadOnly: false,
  renderLineHighlight: 'line',
  matchBrackets: 'always',
  contextmenu: true,
  padding: {top: 8, bottom: 8},
  scrollBeyondLastLine: true,
  scrollbar: {
    vertical: 'auto',
    horizontal: 'auto',
    alwaysConsumeMouseWheel: true,
    handleMouseWheel: true,
  },
};

/** Lines to mark as just changed, 1-based and inclusive. */
export interface LineRange {
  start: number;
  end: number;
}

/**
 * A whole file to edit, filling its box, in the Changes page's Monaco setup. ⌘S saves. A `value` that differs from
 * what's in the editor (Revert, the agent's version) replaces it in place, keeping the cursor and undo.
 */
export function FileEditor({
  path,
  value,
  onChange,
  onSave,
  flash,
  autoFocus,
}: {
  path: string;
  value: string;
  onChange: (text: string) => void;
  onSave: () => void;
  /** Lines the agent just changed; a new array marks them again. */
  flash?: LineRange[];
  /** Takes the cursor once made: a new file is there to be written. */
  autoFocus?: boolean;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const on = useRef({onChange, onSave});
  // The editor is made once per file; the effect below keeps its text in step with `value`.
  const initial = useRef(value);
  useLayoutEffect(() => {
    on.current = {onChange, onSave};
    initial.current = value;
  });

  const focusFirst = useRef(autoFocus);

  useEffect(() => {
    const model = monaco.editor.createModel(initial.current, languageFor(path));
    const e = monaco.editor.create(host.current!, {
      ...EDITING,
      ...codeEditorOptions(),
      model,
    });

    editor.current = e;
    if (focusFirst.current && !hasFocusProtectedOverlay()) e.focus();
    e.addCommand(monacoKeys('save-file'), () => on.current.onSave());

    const sub = model.onDidChangeContent(() =>
      on.current.onChange(model.getValue()),
    );

    // A selection made with the mouse is offered for quoting once it comes up, wherever the drag ended, as whole lines
    // (features/comments).
    const node = host.current!;
    let picking = false;
    const picked = e.onDidChangeCursorSelection(ev => {
      picking = ev.source === 'mouse' && !ev.selection.isEmpty();
      const sel = ev.selection;

      if (sel.isEmpty()) {
        if (getActiveEditorSelection()?.path === path) {
          setActiveEditorSelection(null);
        }
      } else {
        const startLine = sel.startLineNumber;
        const endLine =
          sel.endLineNumber > startLine && sel.endColumn === 1
            ? sel.endLineNumber - 1
            : sel.endLineNumber;

        setActiveEditorSelection({
          path,
          startLine,
          endLine,
          text: model.getValueInRange(sel),
        });
      }
    });

    const onUp = (ev: MouseEvent) => {
      if (!picking) return;
      picking = false;
      if (ev.button !== 0 || ev.ctrlKey) return;
      setTimeout(() => {
        const sel = e.getSelection();
        if (!sel || sel.isEmpty()) return;
        const a = sel.startLineNumber;
        // A drag that ends at the very start of a line means the line above.
        const b =
          sel.endLineNumber > a && sel.endColumn === 1
            ? sel.endLineNumber - 1
            : sel.endLineNumber;

        const ext = path.includes('.') ? path.split('.').pop() : undefined;
        offerSelection({
          rect: () => selectionRect(e, node),
          anchorEl: node,
          text: model.getValueInRange(sel),
          source: {
            kind: 'file',
            ...describeQuote({kind: 'file', path, startLine: a, endLine: b}),
            quote: '',
            code: {
              text: model
                .getLinesContent()
                .slice(a - 1, b)
                .join('\n'),
              ...(ext ? {lang: ext} : {}),
              path,
              startLine: a,
            },
          },
          clear: () => {
            const end = sel.getEndPosition();
            e.setSelection(monaco.Selection.fromPositions(end, end));
          },
        });
      });
    };

    document.addEventListener('mouseup', onUp);

    return () => {
      document.removeEventListener('mouseup', onUp);
      picked.dispose();
      sub.dispose();

      if (getActiveEditorSelection()?.path === path) {
        setActiveEditorSelection(null);
      }

      e.dispose();
      model.dispose();
      editor.current = null;
    };
  }, [path]);

  useEffect(() => {
    const e = editor.current;
    const model = e?.getModel();
    if (!e || !model || model.getValue() === value) return;
    const view = e.saveViewState();
    e.executeEdits('reload', [{range: model.getFullModelRange(), text: value}]);
    if (view) e.restoreViewState(view);
  }, [value]);

  useEffect(() => {
    const e = editor.current;
    if (!e || !flash?.length) return;
    const marks = e.createDecorationsCollection(
      flash.map(f => ({
        range: new monaco.Range(f.start, 1, f.end, 1),
        options: {isWholeLine: true, className: 'agent-changed-line'},
      })),
    );

    e.revealLineInCenterIfOutsideViewport(flash[0]!.start);
    const t = setTimeout(() => marks.clear(), 4000);

    return () => {
      clearTimeout(t);
      marks.clear();
    };
  }, [flash]);

  return <div ref={host} className="size-full" data-quote-offer />;
}

/** Where an editor's selection is on screen, for the quote pill. */
function selectionRect(
  e: monaco.editor.IStandaloneCodeEditor,
  node: HTMLElement,
): DOMRect {
  if (!node.isConnected) return new DOMRect();
  const box = node.getBoundingClientRect();
  if (box.width <= 0 || box.height <= 0) return new DOMRect();
  const sel = e.getSelection();
  const a = sel && e.getScrolledVisiblePosition(sel.getStartPosition());
  const b = sel && e.getScrolledVisiblePosition(sel.getEndPosition());
  if (!a || !b) return new DOMRect();
  const rawTop = box.top + Math.min(a.top, b.top);
  const rawBottom = box.top + Math.max(a.top + a.height, b.top + b.height);
  if (rawBottom <= box.top || rawTop >= box.bottom) return new DOMRect();
  const top = Math.max(box.top, rawTop);
  const bottom = Math.min(box.bottom, rawBottom);
  const left = box.left + Math.min(a.left, b.left);

  return new DOMRect(
    left,
    top,
    Math.max(1, Math.abs(b.left - a.left)),
    Math.max(1, bottom - top),
  );
}

/**
 * The agent's version of a file against the user's unsaved one, inline like the Changes page's diffs. The user's side
 * stays editable, so lines can be brought over by hand before keeping it.
 */
export function CompareEditor({
  path,
  theirs,
  mine,
  onChange,
  onSave,
}: {
  path: string;
  theirs: string;
  mine: string;
  onChange: (text: string) => void;
  onSave: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const on = useRef({onChange, onSave});
  const initial = useRef({theirs, mine});
  const agents = useRef<monaco.editor.ITextModel | null>(null);
  useLayoutEffect(() => {
    on.current = {onChange, onSave};
    initial.current = {theirs, mine};
  });

  useEffect(() => {
    const language = languageFor(path);
    const original = monaco.editor.createModel(
      initial.current.theirs,
      language,
    );

    agents.current = original;
    const modified = monaco.editor.createModel(initial.current.mine, language);
    const diff = monaco.editor.createDiffEditor(host.current!, {
      ...EDITING,
      ...codeEditorOptions(),
      renderSideBySide: false,
      originalEditable: false,
      renderOverviewRuler: false,
      renderIndicators: true,
      hideUnchangedRegions: {enabled: true, contextLineCount: 3},
    });

    const diffViewModel = diff.createViewModel({original, modified});
    diff.setModel(diffViewModel);
    diff
      .getModifiedEditor()
      .addCommand(monacoKeys('save-file'), () => on.current.onSave());

    const sub = modified.onDidChangeContent(() =>
      on.current.onChange(modified.getValue()),
    );

    return () => {
      sub.dispose();
      // Monaco 0.52 leaks the RefCounted wrapper created inside setModel(), so disposing the editor alone
      // never disposes the DiffEditorViewModel (or cancels its in-flight worker diff). Dispose it directly
      // right after the editor so the cancellation token fires before the deferred model disposal.
      diff.dispose();
      diffViewModel.dispose();
      setTimeout(() => {
        original.dispose();
        modified.dispose();
      }, 0);
    };
  }, [path]);

  // The agent wrote the file again: keeping the user's version replaces this one, so it's the one to show.
  useEffect(() => {
    if (agents.current?.getValue() !== theirs) agents.current?.setValue(theirs);
  }, [theirs]);

  return <div ref={host} className="size-full" />;
}
