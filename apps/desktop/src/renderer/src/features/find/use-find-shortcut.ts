import {useEffect, useRef} from 'react';

import {local} from '@/lib/host';
import {IS_MAC} from '@/lib/platform';
import {isShortcutsCaptureActive} from '@/lib/shortcuts-capture';

import {
  editorSelection,
  focusedEditor,
  onEditorFindResult,
  runEditorFind,
  targetEditor,
} from './editor-find';
import {findShortcut} from './find-shortcut';

/** The selected text, when it's a short single line worth searching for, as Chrome seeds its bar. */
function selectedText(): string {
  const text = window.getSelection()?.toString() ?? '';

  return text.length <= 200 && !text.includes('\n') ? text : '';
}

/**
 * Cmd+F (Ctrl+F elsewhere) opens the find bar over the window; Cmd+G / Cmd+Shift+G (Ctrl and F3 / Shift+F3
 * elsewhere) step through its matches. In a
 * code editor it searches the editor's whole file, in place of Monaco's own find.
 * `view` names what the window shows; when it changes, an open search runs again over the new content.
 * Only on the user's own machine: the find bar is a view main lays over the window.
 */
export function useFindShortcut(
  view: string,
  onOpenOverride?: () => boolean,
): void {
  const overrideRef = useRef(onOpenOverride);

  useEffect(() => {
    overrideRef.current = onOpenOverride;
  }, [onOpenOverride]);

  useEffect(() => {
    const api = local();
    if (!api) return;

    const onKey = (e: KeyboardEvent) => {
      if (isShortcutsCaptureActive()) return;
      const action = findShortcut(e, IS_MAC);
      if (!action) return;
      // Before Monaco sees it, so its own find widget never opens.
      e.preventDefault();
      e.stopPropagation();
      if (action !== 'open') return void api.findStep(action === 'next');
      if (overrideRef.current?.()) return;
      const editor = focusedEditor();

      if (editor) {
        targetEditor(editor);
        void api.findOpen(null, editorSelection(editor), true);
      } else void api.findOpen(null, selectedText(), false);
    };

    // Capture phase, like Cmd+K, so a focused control doesn't swallow it first.
    window.addEventListener('keydown', onKey, true);
    onEditorFindResult(r => void api.findEditorResult(r.active, r.matches));
    const offEditor = api.onFindEditor(command => void runEditorFind(command));

    return () => {
      window.removeEventListener('keydown', onKey, true);
      onEditorFindResult(() => {});
      offEditor();
    };
  }, []);

  useEffect(() => {
    const api = local();
    if (!api) return;
    // A moment later, so the new view has rendered (and a thread's messages arrived) before it's searched.
    const timer = setTimeout(() => void api.findRefresh(), 300);

    return () => clearTimeout(timer);
  }, [view]);
}
