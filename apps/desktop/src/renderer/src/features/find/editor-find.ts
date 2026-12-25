import type {
  FindEditorCommand,
  FindResult,
} from '@n8n-werk/protocol/host-api/ipc';

/**
 * Find in a code editor, driven by the app's find bar: Monaco's own find (its search over the whole file, highlights
 * and scrolling to a match) with its widget hidden. Chromium's find over the page can't do this, as Monaco only draws
 * the lines on screen.
 *
 * The editors register themselves (see changes/monaco.ts), and what's used of them is typed here, so this code doesn't
 * load Monaco into the app's first bundle.
 */

interface Disposable {
  dispose(): void;
}

/** What find uses of a Monaco code editor. */
export interface FindableEditor {
  hasTextFocus(): boolean;
  getDomNode?(): HTMLElement | null;
  getSelection(): {
    isEmpty(): boolean;
    startLineNumber: number;
    endLineNumber: number;
  } | null;
  getModel(): {getValueInRange(range: object): string} | null;
  getContribution(id: string): unknown;
  onDidDispose(listener: () => void): Disposable;
}

/** What find uses of Monaco's find controller (contrib/find/browser/findController). */
interface FindController {
  start(options: object, state: object): Promise<void>;
  getState(): {
    isRevealed: boolean;
    matchesCount: number;
    matchesPosition: number;
    change(state: object, moveCursor: boolean): void;
    onFindReplaceStateChange(listener: () => void): Disposable;
  };
  moveToNextMatch(): boolean;
  moveToPrevMatch(): boolean;
  closeFindWidget(): void;
}

const FIND_CONTROLLER = 'editor.contrib.findController';

const editors = new Set<FindableEditor>();

/** The editor the bar was opened from and its search, while the bar searches it. */
let current: {
  editor: FindableEditor;
  controller: FindController;
  watch: Disposable | null;
} | null = null;

let report: (result: FindResult) => void = () => {};

/** What the open find bar searches in the window: its page, through Chromium's find, or a code editor. */
let searching: 'page' | 'editor' | null = null;

const pageFindListeners = new Set<() => void>();

/** The find bar opened over the window (or moved to searching something else in it), or closed (null). */
export function setSearching(next: typeof searching): void {
  const was = pageFindOpen();
  searching = next;
  if (pageFindOpen() !== was) for (const l of pageFindListeners) l();
}

/** The view changed while the bar was open: main searches the page from then on, whatever it searched before. */
export function searchPageIfOpen(): void {
  if (searching) setSearching('page');
}

/** Whether Chromium's find searches the page, so an editor has to have all its lines in it to be searched whole. */
export function pageFindOpen(): boolean {
  return searching === 'page';
}

export function onPageFind(listener: () => void): () => void {
  pageFindListeners.add(listener);

  return () => pageFindListeners.delete(listener);
}

/** Called for every code editor Monaco makes, including a diff's two sides. */
export function trackEditor(editor: FindableEditor): void {
  editors.add(editor);
  editor.onDidDispose(() => {
    editors.delete(editor);

    if (current?.editor === editor) {
      current.watch?.dispose();
      current = null;
      report({active: 0, matches: 0});
    }
  });
}

/** Sends where the search stands to the find bar. */
export function onEditorFindResult(listener: (result: FindResult) => void) {
  report = listener;
}

/** The code editor the user is typing in, if any. */
export function focusedEditor(): FindableEditor | null {
  for (const editor of editors) if (editor.hasTextFocus()) return editor;

  return null;
}

/** The single visible code editor on screen when none has text focus (e.g. a file tab opened via Quick Open). */
export function visibleEditor(): FindableEditor | null {
  let found: FindableEditor | null = null;

  for (const editor of editors) {
    const node = editor.getDomNode?.();
    if (!node || !node.isConnected) continue;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) continue;
    if (found) return null;
    found = editor;
  }

  return found;
}

/** The editor's selected text, when it's a short single line worth searching for. */
export function editorSelection(editor: FindableEditor): string {
  const sel = editor.getSelection();
  if (!sel || sel.isEmpty() || sel.startLineNumber !== sel.endLineNumber)
    return '';
  const text = editor.getModel()?.getValueInRange(sel) ?? '';

  return text.length <= 200 ? text : '';
}

/** Makes `editor` the one the next search runs in; a search in another one ends. */
export function targetEditor(editor: FindableEditor): void {
  if (current?.editor === editor) return;
  end(false);
  const controller = editor.getContribution(FIND_CONTROLLER) as
    | FindController
    | null
    | undefined;

  if (controller) current = {editor, controller, watch: null};
}

/** Runs what the find bar asked of the editor search. */
export async function runEditorFind(command: FindEditorCommand) {
  if (command.type === 'closed') return setSearching(null);
  if (command.type === 'close') return end(command.focus);
  const target = current;

  if (!target) {
    report({active: 0, matches: 0});

    return;
  }

  const {controller} = target;

  if (command.type === 'step') {
    if (command.forward) controller.moveToNextMatch();
    else controller.moveToPrevMatch();
  } else {
    if (!controller.getState().isRevealed) {
      // Starts Monaco's find, without its widget's say: no seeding from the selection, no focus, plain text.
      await controller.start(
        {
          forceRevealReplace: false,
          seedSearchStringFromSelection: 'none',
          seedSearchStringFromNonEmptySelection: false,
          seedSearchStringFromGlobalClipboard: false,
          shouldFocus: 0,
          shouldAnimate: false,
          updateSearchScope: false,
          loop: true,
        },
        {
          searchString: '',
          isRegex: false,
          wholeWord: false,
          isReplaceRevealed: false,
        },
      );

      if (current !== target) return;
      // The count changes as the file does (an editable one); the bar follows it.
      target.watch = controller
        .getState()
        .onFindReplaceStateChange(() => send(target));
    }

    // Moving the cursor picks out the first match from where the search started, as Monaco's own typing does.
    controller
      .getState()
      .change(
        {searchString: command.query, matchCase: command.matchCase},
        true,
      );
  }

  send(target);
}

function send(target: NonNullable<typeof current>) {
  if (current !== target) return;
  const state = target.controller.getState();
  report({active: state.matchesPosition, matches: state.matchesCount});
}

/** Ends the editor search, leaving its match selected; `focus` gives the editor the focus back. */
function end(focus: boolean) {
  const target = current;
  current = null;
  if (!target) return;
  target.watch?.dispose();
  if (focus) target.controller.closeFindWidget();
  else if (target.controller.getState().isRevealed)
    target.controller.getState().change({isRevealed: false}, false);
}
