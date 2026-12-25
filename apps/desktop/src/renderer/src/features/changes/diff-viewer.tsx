import {PencilIcon, XIcon} from 'lucide-react';
import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {createRoot, type Root} from 'react-dom/client';

import {Button} from '@/components/ui/button';
import {CommentPin, QUOTE_TAG} from '@/features/comments/comment-pin';
import {onPageFind, pageFindOpen} from '@/features/find/editor-find';
import {
  getActiveEditorSelection,
  setActiveEditorSelection,
} from '@/features/voice/active-selection';
import {screenReaderEnabled} from '@/lib/accessibility';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {codeEditorOptions} from './code-theme';
import {drawnSpan} from './drawn-span';
import {EDITOR_OPTIONS} from './editor-options';

import './diff-viewer.css';
import {languageFor, monaco} from './monaco';
import {lineLabel, type ReviewComment} from './review';
import type {Draft, ReviewDraft} from './review-drafts';
import type {ReviewApi} from './use-review';

export type {Draft};

/** Something shown under a line of either side, such as a conversation already on it. Keys keep its state. */
export interface DiffNote {
  key: string;
  side: 'new' | 'old';
  /** 1-based, on that side. */
  line: number;
  node: ReactNode;
}

/**
 * Without `onStartDraft` the diff is view-only: no "+" to comment, as where the transcript shows one tool call's edit.
 * Without line numbers it shows neither column, for a snippet whose place in the file isn't known.
 */
interface Props {
  path: string;
  original: string;
  modified: string;
  comments?: ReviewComment[];
  /** 1-based global comment number by comment id, matching the Review changes menu. */
  commentNumbers?: Map<string, number>;
  drafts?: ReviewDraft[];
  /** Other comments are waiting, so a new one joins the review rather than starting it. */
  reviewing?: boolean;
  onStartDraft?: (draft: Draft) => void;
  onChangeDraft?: (key: string, text: string) => void;
  onCancelDraft?: (key: string) => void;
  onAddComment?: (key: string, text: string) => void;
  /** Asks about the drafted lines instead of commenting; without it the draft can only comment. */
  onAsk?: (key: string, text: string) => void;
  commentEdits?: ReviewApi['commentEdits'];
  onEditComment?: (id: string, text: string) => void;
  onDeleteComment?: (id: string) => void;
  lineNumbers?: boolean;
  sideBySide?: boolean;
  notes?: DiffNote[];
  /**
   * Kept built away from the view: resizes don't lay it out (with many kept, that made resizing the window lag); it
   * lays out once when this turns false.
   */
  offscreen?: boolean;
  /** Height to hold before Monaco finishes folding unchanged lines, so remounting offscreen diffs never jumps. */
  initialHeight?: number;
  /** Called with the editor's measured height once unchanged lines are folded. */
  onHeightChange?: (height: number) => void;
}

/** The most a diff shows of its file while the unchanged lines aren't folded away yet. */
const UNFOLDED_HEIGHT = 400;

const NO_COMMENTS: ReviewComment[] = [];
const NO_DRAFTS: ReviewDraft[] = [];
const NO_NOTES: DiffNote[] = [];

/**
 * One file's unified diff in Monaco, in the app's code theme. It grows to fit its content so the page scrolls,
 * not the editor, and review comments sit under the lines they're on. In a tall diff the editor itself only covers the
 * part near the window and follows the page's scroll, as Monaco draws every line the editor is tall enough to show.
 */
export function DiffViewer(props: Props) {
  const {
    path,
    original,
    modified,
    comments = NO_COMMENTS,
    drafts = NO_DRAFTS,
    notes = NO_NOTES,
  } = props;

  const lineNumbers = props.lineNumbers ?? true;
  const sideBySide = props.sideBySide ?? false;
  const canAsk = Boolean(props.onAsk);
  const deletedFile = modified === '' && original !== '';
  const wholeFile = deletedFile || (original === '' && modified !== '');
  // The diff's changed ranges, to place notes on removed lines; null until Monaco has worked them out.
  const [lineChanges, setLineChanges] = useState<
    readonly monaco.editor.ILineChange[] | null
  >(null);

  const frame = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  // The "+" over a removed line, which Monaco draws outside its own lines and so can't decorate.
  const [removedPlus, setRemovedPlus] = useState<{
    top: number;
    left: number;
    draft: Draft;
  } | null>(null);

  // The editor that shows the file and takes comments: the diff's modified side, or the plain editor.
  const [editor, setEditor] = useState<monaco.editor.ICodeEditor | null>(null);
  // In side-by-side mode, the original pane is a full editor too and hosts old-side comments and notes.
  const [origEditor, setOrigEditor] =
    useState<monaco.editor.ICodeEditor | null>(null);

  // Lays out a diff whose host resized while it was offscreen; null while there's no editor.
  const relayout = useRef<(() => void) | null>(null);

  // Handlers change every render; the editor's listeners and zones read the latest through this.
  const latest = useRef(props);
  useLayoutEffect(() => {
    latest.current = props;
  });

  // Hold the caller's known height before the first paint so remounting an offscreen card above the viewport
  // never collapses to 0px while Monaco spins up.
  useLayoutEffect(() => {
    if (props.initialHeight && host.current && !host.current.style.height) {
      host.current.style.height = `${props.initialHeight}px`;
    }
  }, [props.initialHeight]);

  useEffect(() => {
    const language = languageFor(path);
    const originalModel = monaco.editor.createModel(original, language);
    const modifiedModel = monaco.editor.createModel(modified, language);

    // Monaco diffs a new file against one empty line, so it showed a removed line 1 above the file (and a deleted
    // file an added one). A file that is wholly new or deleted gets a plain editor with every line marked instead.
    const whole =
      original === '' && modified !== ''
        ? 'added'
        : modified === '' && original !== ''
          ? 'deleted'
          : null;

    const shownModel = whole === 'deleted' ? originalModel : modifiedModel;
    const commentSide = whole === 'deleted' ? 'old' : 'new';
    let diff: monaco.editor.IStandaloneDiffEditor | null = null;
    let diffViewModel: monaco.editor.IDiffEditorViewModel | null = null;
    let side: monaco.editor.ICodeEditor;
    let orig: monaco.editor.ICodeEditor | null = null;
    let revealFrame = 0;
    let revealed = false;
    // Until the diff is worked out the editor holds the whole file, with nothing folded away yet. Keep it hidden
    // until folding lands (or, for whole-file added/deleted views, until Monaco has painted its first frame at real
    // width) so the user never sees an empty/unfolded/0-line intermediate frame or scrollbar reflow.
    let folded = true;
    const hostEl = host.current!;
    hostEl.style.visibility = 'hidden';

    const reveal = () => {
      if (revealed || !folded || hostEl.clientWidth === 0) return;
      if (revealFrame) return;
      revealFrame = requestAnimationFrame(() => {
        revealFrame = 0;
        revealed = true;
        hostEl.style.visibility = '';
      });
    };

    // `automaticLayout: false`: we drive layout from our own ResizeObserver and skip 0x0 hidden tabs, so hiding a
    // tab (`display: none`) doesn't make Monaco re-wrap every line to 0px and then snap back when reopened.
    const options: monaco.editor.IEditorOptions = {
      ...EDITOR_OPTIONS,
      ...codeEditorOptions(),
      automaticLayout: false,
      ...(lineNumbers ? {} : {lineNumbers: 'off'}),
    };

    if (whole) {
      const plain = monaco.editor.create(hostEl, {
        ...options,
        model: shownModel,
      });

      const last = shownModel.getLineCount();
      plain.createDecorationsCollection([
        {
          range: new monaco.Range(
            1,
            1,
            last,
            shownModel.getLineMaxColumn(last),
          ),
          options: {
            isWholeLine: true,
            className:
              whole === 'added' ? 'review-line-insert' : 'review-line-delete',
            // With numbers, their colour marks the lines, as in the diff; without, a +/− sign does.
            ...(lineNumbers
              ? {
                  lineNumberClassName:
                    whole === 'added'
                      ? 'review-number-insert'
                      : 'review-number-delete',
                }
              : {
                  linesDecorationsClassName:
                    whole === 'added'
                      ? 'review-sign-insert'
                      : 'review-sign-delete',
                }),
          },
        },
      ]);

      side = plain;
    } else {
      announceTokenized(originalModel);
      diff = monaco.editor.createDiffEditor(hostEl, {
        ...options,
        originalEditable: false,
        renderSideBySide: sideBySide,
        useInlineViewWhenSpaceIsLimited: false,
        renderIndicators: true,
        renderMarginRevertIcon: false,
        renderOverviewRuler: false,
        hideUnchangedRegions: {
          enabled: true,
          contextLineCount: 3,
          minimumLineCount: 3,
          revealLineCount: 20,
        },
        diffWordWrap: 'on',
      });

      diffViewModel = diff.createViewModel({
        original: originalModel,
        modified: modifiedModel,
      });

      diff.setModel(diffViewModel);
      const changed = diff;
      folded = false;
      changed.onDidUpdateDiff(() => {
        setLineChanges(changed.getLineChanges());
        if (folded) return;
        folded = true;
        fit();

        // Force Monaco to lay out at the folded height, then wait one animation frame for its async view
        // render to paint the folded lines before revealing so the first visible frame is final.
        if (hostEl.clientWidth > 0) {
          layout();
          reveal();
        }
      });

      // In the unified view the modified editor shows everything; in side-by-side mode both panes are live.
      side = diff.getModifiedEditor();
      orig = sideBySide ? diff.getOriginalEditor() : null;

      if (lineNumbers) {
        if (!sideBySide) {
          // The unified view keeps a sliver of the original editor to the left for its line numbers, which made two
          // number columns. There's one instead: added and unchanged lines show their new number, added ones in the
          // insert colour, and removed lines a "−" in its place (see the CSS).
          diff
            .getOriginalEditor()
            .updateOptions({lineNumbers: 'off', lineDecorationsWidth: 0});
        }

        const added = side.createDecorationsCollection();
        const removed = orig?.createDecorationsCollection();
        const shown = diff;

        const markChangedNumbers = () => {
          const changes = shown.getLineChanges() ?? [];
          added.set(
            changes
              .filter(c => c.modifiedEndLineNumber > 0)
              .map(c => ({
                range: new monaco.Range(
                  c.modifiedStartLineNumber,
                  1,
                  c.modifiedEndLineNumber,
                  1,
                ),
                options: {
                  isWholeLine: true,
                  lineNumberClassName: 'review-number-insert',
                },
              })),
          );

          removed?.set(
            changes
              .filter(c => c.originalEndLineNumber > 0)
              .map(c => ({
                range: new monaco.Range(
                  c.originalStartLineNumber,
                  1,
                  c.originalEndLineNumber,
                  1,
                ),
                options: {
                  isWholeLine: true,
                  lineNumberClassName: 'review-number-delete',
                },
              })),
          );
        };

        diff.onDidUpdateDiff(markChangedNumbers);
        markChangedNumbers();
      }
    }

    let laidOutWidth = 0;
    let laidOutHeight = 0;
    // Resized while offscreen: laid out when it comes near instead.
    let stale = false;

    const layout = () => {
      if (!host.current) return;
      const {clientWidth: width, clientHeight: height} = host.current;
      if (width === 0 || height === 0) return;
      laidOutWidth = width;
      laidOutHeight = height;
      stale = false;
      draw(true);

      // The width a comment is measured at while its place isn't drawn.
      for (const e of editors)
        e.getContainerDomNode().style.setProperty(
          '--review-zone-width',
          `${e.getLayoutInfo().contentWidth}px`,
        );
    };

    const editors = diff
      ? [diff.getOriginalEditor(), diff.getModifiedEditor()]
      : [side];

    // The part of the diff the editor covers.
    let drawn = {top: 0, height: 0};

    const holdScroll = () => {
      for (const e of editors)
        if (e.getScrollTop() !== drawn.top)
          e.setScrollTop(drawn.top, monaco.editor.ScrollType.Immediate);
    };

    /** Puts the editor over the part of the diff near the window, scrolled to the lines that belong there. */
    const draw = (resized = false) => {
      if (laidOutHeight === 0 || hostEl.clientWidth === 0) return;
      let next = {top: 0, height: laidOutHeight};

      // Chromium's find and screen readers only reach lines that are in the page.
      if (!pageFindOpen() && !screenReaderEnabled()) {
        const hostTop = hostEl.getBoundingClientRect().top;
        next = drawnSpan(
          laidOutHeight,
          -hostTop,
          window.innerHeight,
          heldZones(hostEl).map(zone => {
            const box = zone.getBoundingClientRect();

            return {top: box.top - hostTop, bottom: box.bottom - hostTop};
          }),
        );
      }

      const moved = next.top !== drawn.top;
      const sized = resized || next.height !== drawn.height;
      drawn = next;
      (hostEl.firstElementChild as HTMLElement).style.top = `${next.top}px`;
      if (sized)
        (diff ?? side).layout({width: laidOutWidth, height: next.height});
      holdScroll();
      // Now rather than in Monaco's next frame, so the lines never trail the editor's move.
      if (moved) for (const e of editors) e.render();
    };

    const fit = () => {
      if (!host.current) return;
      // While the tab is hidden (`display: none`, width 0), Monaco can't measure wrapped lines. Skip sizing until
      // the host has real width.
      if (host.current.clientWidth === 0) return;

      // Before the diff worker folds unchanged regions, keep the caller's known height instead of jumping to
      // UNFOLDED_HEIGHT (which would shift scroll position when a card above the viewport remounts).
      if (!folded && latest.current.initialHeight) {
        const px = `${latest.current.initialHeight}px`;

        if (host.current.style.height !== px) {
          host.current.style.height = px;
          layout();
        }

        return;
      }

      const height = Math.max(
        side.getContentHeight(),
        orig ? orig.getContentHeight() : 0,
        20,
      );

      const next = folded ? height : Math.min(height, UNFOLDED_HEIGHT);
      const px = `${next}px`;

      if (host.current.style.height !== px) {
        host.current.style.height = px;
        layout();
      }

      if (folded) latest.current.onHeightChange?.(next);
    };

    const resized = () => {
      if (!host.current || host.current.clientWidth === 0) return;
      const {clientWidth: width, clientHeight: height} = host.current;

      if (
        width === laidOutWidth &&
        height === laidOutHeight &&
        (revealed || revealFrame !== 0)
      ) {
        stale = false;

        return;
      }

      if (latest.current.offscreen) {
        stale = true;

        return;
      }

      stale = false;
      layout();
      fit();
      reveal();
    };

    const resizeObserver = new ResizeObserver(resized);

    relayout.current = () => {
      if (stale) resized();
    };

    resizeObserver.observe(hostEl);
    side.onDidContentSizeChange(fit);
    orig?.onDidContentSizeChange(fit);
    fit();

    // Only the page scrolls: Monaco reveals the cursor and find's matches by scrolling itself.
    for (const e of editors) {
      e.onDidScrollChange(holdScroll);
      e.onDidContentSizeChange(holdScroll);
    }

    const onScroll = (e: Event) => {
      if ((e.target as Node).contains(hostEl)) draw();
    };

    window.addEventListener('scroll', onScroll, {capture: true, passive: true});
    const offPageFind = onPageFind(() => draw());

    // The diff also moves without a scroll, as when a file above it folds or the window grows: then the view leaves
    // the drawn part, which changes how much of it shows.
    const uncovered = new IntersectionObserver(() => draw(), {
      threshold: Array.from({length: 101}, (_, i) => i / 100),
    });

    uncovered.observe(hostEl.firstElementChild!);

    // Whole-file added/deleted views are already "folded" and don't wait on the diff worker; lay out and reveal
    // once Monaco has painted its first frame at real width.
    if (whole && hostEl.clientWidth > 0) {
      layout();
      reveal();
    }

    // The editor is as tall as its content, so Monaco's own reveal (find's next/previous match) has nothing to
    // scroll. When the selection lands outside what the page shows, the page scrolls to it instead.
    // Where the visible page starts: below the sticky file header, which sits over the code.
    const visibleTop = (scroller: HTMLElement) =>
      host.current
        ?.closest('section')
        ?.querySelector('header')
        ?.getBoundingClientRect().bottom ??
      scroller.getBoundingClientRect().top;

    side.onDidChangeCursorSelection(e => {
      const sel = e.selection;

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

        const text = side.getModel()?.getValueInRange(sel) ?? '';
        setActiveEditorSelection({
          path,
          startLine,
          endLine,
          text,
          diff: true,
        });
      }

      if (sel.isEmpty() || !host.current) return;
      const scroller = scrollParent(host.current);
      if (!scroller) return;
      const view = scroller.getBoundingClientRect();
      const top =
        host.current.getBoundingClientRect().top +
        side.getTopForLineNumber(sel.startLineNumber);

      const bottom =
        host.current.getBoundingClientRect().top +
        side.getBottomForLineNumber(sel.endLineNumber);

      // Clear of the sticky header and the find bar under it.
      if (top >= visibleTop(scroller) + 48 && bottom <= view.bottom - 16)
        return;
      scroller.scrollBy({top: top - view.top - view.height / 3});
    });

    // The focus can go to something away from the drawn part: a card (by Tab, or a new comment under a tall block of
    // removed lines), or the code, whose input sits at the cursor. The page scrolls to where that belongs, as the
    // browser does for what's drawn.
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement;
      const editor = editors.find(x =>
        x.getContainerDomNode().contains(target),
      );

      const scroller = scrollParent(hostEl);
      if (!editor || !scroller) return;
      const zone = target.closest<HTMLElement>('.review-zone');
      let top: number;

      if (zone) {
        // A card just added near the view is only waiting for Monaco's next frame.
        editor.render();
        if (zone.hasAttribute('monaco-visible-view-zone')) return;
        const line = Number(zone.dataset.line);
        const end =
          line < editor.getModel()!.getLineCount()
            ? editor.getTopForLineNumber(line + 1)
            : editor.getContentHeight();

        top = end - zone.scrollHeight;
      } else {
        // Not on a click, which brings the cursor to it, or when the window gets the focus back.
        if (!e.relatedTarget || hostEl.matches(':active')) return;
        top = editor.getTopForLineNumber(editor.getPosition()?.lineNumber ?? 1);
        if (top >= drawn.top && top < drawn.top + drawn.height) return;
      }

      const view = scroller.getBoundingClientRect();
      scroller.scrollBy({
        top:
          hostEl.getBoundingClientRect().top + top - view.top - view.height / 3,
      });

      draw();
      // Still hidden, its line is folded away: the focus would sit on something unseen.
      if (zone && !zone.hasAttribute('monaco-visible-view-zone')) target.blur();
    };

    hostEl.addEventListener('focusin', onFocusIn);

    const hoverable = [
      monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS,
      monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS,
      monaco.editor.MouseTargetType.CONTENT_TEXT,
      monaco.editor.MouseTargetType.CONTENT_EMPTY,
    ];

    const wireCommenting = (
      targetEditor: monaco.editor.ICodeEditor,
      model: monaco.editor.ITextModel,
      draftSide: 'new' | 'old',
      anchorFor: (endLine: number) => number,
    ) => {
      const glyph = targetEditor.createDecorationsCollection();
      // Pressing the "+" and dragging to another line comments on every line between, as on GitHub. Without a
      // drag, a selection the line falls in sets the range instead.
      const dragRange = targetEditor.createDecorationsCollection();
      let drag: {from: number; to: number} | null = null;

      targetEditor.onMouseMove(e => {
        if (!latest.current.onStartDraft) return;
        const line = e.target.position?.lineNumber;
        if (drag) return glyph.clear();

        if (line && hoverable.includes(e.target.type)) {
          glyph.set([
            {
              range: new monaco.Range(line, 1, line, 1),
              options: {linesDecorationsClassName: 'review-add-glyph'},
            },
          ]);
        } else {
          glyph.clear();
        }
      });

      targetEditor.onMouseLeave(() => glyph.clear());

      const showDrag = () => {
        if (!drag) return dragRange.clear();
        const [start, end] = [
          Math.min(drag.from, drag.to),
          Math.max(drag.from, drag.to),
        ];

        dragRange.set([
          {
            range: new monaco.Range(start, 1, end, 1),
            options: {
              isWholeLine: true,
              className: 'review-draft-line',
              linesDecorationsClassName: 'review-draft-gutter',
            },
          },
        ]);
      };

      const finishDrag = () => {
        if (!drag) return;
        let [start, end] = [
          Math.min(drag.from, drag.to),
          Math.max(drag.from, drag.to),
        ];

        drag = null;
        dragRange.clear();
        const selection = targetEditor.getSelection();

        if (
          start === end &&
          selection &&
          !selection.isEmpty() &&
          start >= selection.startLineNumber &&
          start <= selection.endLineNumber
        ) {
          start = selection.startLineNumber;
          end = selection.endLineNumber;
          if (selection.endColumn === 1 && end > start) end -= 1;
        }

        // Monaco selects the lines the drag passed over; the highlight takes over from here.
        targetEditor.setSelection(new monaco.Selection(start, 1, start, 1));
        const code = model.getValueInRange(
          new monaco.Range(start, 1, end, model.getLineMaxColumn(end)),
        );

        latest.current.onStartDraft?.({
          side: draftSide,
          startLine: start,
          endLine: end,
          anchor: anchorFor(end),
          code,
        });
      };

      targetEditor.onMouseDown(e => {
        const onPlus =
          e.target.type ===
            monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS &&
          e.target.element?.classList.contains('review-add-glyph');

        if (!onPlus || !e.target.position) return;
        const line = e.target.position.lineNumber;
        drag = {from: line, to: line};
        showDrag();
      });

      // Monaco has no public drag event and captures the pointer while pressed, so the window follows it.
      const onDragMove = (e: MouseEvent) => {
        if (!drag) return;
        const target = targetEditor.getTargetAtClientPoint(
          e.clientX,
          e.clientY,
        );

        const line = target?.position?.lineNumber;
        if (!line || line === drag.to) return;
        drag.to = line;
        showDrag();
      };

      window.addEventListener('mousemove', onDragMove);
      targetEditor.onMouseUp(finishDrag);
      window.addEventListener('mouseup', finishDrag);

      return () => {
        window.removeEventListener('mouseup', finishDrag);
        window.removeEventListener('mousemove', onDragMove);
      };
    };

    const unwireMain = wireCommenting(
      side,
      shownModel,
      commentSide,
      end => end,
    );

    const unwireOrig = orig
      ? wireCommenting(
          orig,
          originalModel,
          'old',
          end =>
            noteAnchor(
              {key: '', side: 'old', line: end, node: null},
              false,
              diff?.getLineChanges() ?? null,
            ) ?? end,
        )
      : null;

    // Removed lines are a block Monaco renders between the lines, with its own "copy" lightbulb menu. That menu
    // is hidden in CSS and kept from clicks here, and hovering a removed line offers a comment instead.
    const removedBlocks = () => [
      ...host.current!.querySelectorAll('.view-lines.line-delete'),
    ];

    // Monaco adds a block for each change that removed lines, in order; most aren't drawn, so their place on screen
    // can't tell which change they're for.
    const blockChanges = () => {
      const changes = (diff?.getLineChanges() ?? []).filter(
        c => c.originalEndLineNumber > 0,
      );

      return new Map(removedBlocks().map((b, i) => [b, changes[i]]));
    };

    /** The line after which a removed-lines block sits, and the removed line each of its rows shows. */
    const blockLines = (
      block: Element,
      change = blockChanges().get(block),
    ): {anchor: number; lines: number[]} | null => {
      if (!change) return null;
      // The block sits after the line before the change, or after the line a pure deletion followed.
      const anchor =
        change.modifiedEndLineNumber === 0
          ? change.modifiedStartLineNumber
          : change.modifiedStartLineNumber - 1;

      // A wrapped line takes several rows: each removed line uses rows until its text is used up.
      const rows = [...block.children];
      const lines: number[] = [];
      let next = 0;

      for (
        let line = change.originalStartLineNumber;
        line <= change.originalEndLineNumber;
        line++
      ) {
        const length = originalModel.getLineLength(line);
        let used = 0;

        while (next < rows.length) {
          used += rows[next++]!.textContent?.length ?? 0;
          lines.push(line);
          if (used >= length) break;
        }
      }

      return {anchor, lines};
    };

    const removedLineAt = (
      y: number,
    ): {
      line: number;
      anchor: number;
      rowTop: number;
      markerRight: number | null;
    } | null => {
      // Only the height counts: the line's gutter, where its "+" sits, is left of the block, so moving the pointer
      // there to click the "+" would otherwise count as leaving the line and hide it, as other lines' gutters don't.
      const within = (el: Element) => {
        const r = el.getBoundingClientRect();

        return y >= r.top && y < r.bottom;
      };

      const block = removedBlocks().find(within);
      const found = block && blockLines(block);
      if (!block || !found) return null;
      const rows = [...block.children];
      const row = rows.findIndex(within);
      const line = found.lines[row];
      if (line === undefined) return null;
      const margin = [
        ...host.current!.querySelectorAll('.inline-deleted-margin-view-zone'),
      ].find(within);

      return {
        line,
        anchor: found.anchor,
        rowTop: rows[row]!.getBoundingClientRect().top,
        markerRight: margin?.getBoundingClientRect().right ?? null,
      };
    };

    // Removed lines aren't part of the editor's text, so Monaco can't copy them; they're selected natively (see
    // the CSS). A plain copy would keep Monaco's no-break spaces and split wrapped lines, so it's rebuilt here.
    const onCopy = (e: ClipboardEvent) => {
      const selection = document.getSelection();
      const active = document.activeElement;
      // Monaco and the comment boxes copy their own selections.
      if (
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLInputElement
      )
        return;
      if (
        !selection ||
        selection.isCollapsed ||
        selection.rangeCount === 0 ||
        !e.clipboardData
      )
        return;
      const range = selection.getRangeAt(0);
      const blocks = removedBlocks().filter(b => range.intersectsNode(b));
      if (blocks.length === 0) return;
      const changes = blockChanges();
      const text = blocks
        .map(b => removedText(b, range, blockLines(b, changes.get(b))?.lines))
        .filter(t => t !== '')
        .join('\n');

      if (!text) return;
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
    };

    if (!sideBySide) document.addEventListener('copy', onCopy);
    const el = frame.current!;

    const onMove = (e: MouseEvent) => {
      if (!diff || sideBySide || !latest.current.onStartDraft) return;
      // The "+" sits left of the removed block, so moving onto it would otherwise count as leaving the line and
      // hide it before it could be clicked.
      if ((e.target as Element).closest?.('.review-add-float')) return;
      const hit = removedLineAt(e.clientY);
      if (!hit) return setRemovedPlus(null);
      const {line, anchor, rowTop, markerRight} = hit;
      const base = el.getBoundingClientRect();
      setRemovedPlus({
        top: rowTop - base.top,
        left:
          (markerRight ?? base.left + side.getLayoutInfo().contentLeft) -
          base.left,
        draft: {
          side: 'old',
          startLine: line,
          endLine: line,
          anchor,
          code: originalModel.getLineContent(line),
        },
      });
    };

    const onLeave = () => setRemovedPlus(null);

    const blockMenu = (e: MouseEvent) => {
      if (
        (e.target as Element).closest?.(
          '.line-delete, .inline-deleted-margin-view-zone',
        )
      )
        e.stopPropagation();
    };

    if (!sideBySide) {
      el.addEventListener('mousemove', onMove);
      el.addEventListener('mouseleave', onLeave);
      el.addEventListener('mousedown', blockMenu, true);
    }

    let disposed = false;
    queueMicrotask(() => {
      if (!disposed) {
        setEditor(side);
        setOrigEditor(orig);
      }
    });

    return () => {
      disposed = true;
      resizeObserver.disconnect();
      uncovered.disconnect();
      window.removeEventListener('scroll', onScroll, {capture: true});
      hostEl.removeEventListener('focusin', onFocusIn);
      offPageFind();
      relayout.current = null;

      if (!sideBySide) {
        document.removeEventListener('copy', onCopy);
        el.removeEventListener('mousemove', onMove);
        el.removeEventListener('mouseleave', onLeave);
        el.removeEventListener('mousedown', blockMenu, true);
      }

      unwireMain();
      unwireOrig?.();
      setRemovedPlus(null);

      if (getActiveEditorSelection()?.path === path) {
        setActiveEditorSelection(null);
      }

      setEditor(null);
      setOrigEditor(null);
      setLineChanges(null);
      if (revealFrame) cancelAnimationFrame(revealFrame);
      hostEl.style.visibility = '';
      // Monaco 0.52 leaks the RefCounted wrapper created inside setModel(), so disposing the editor alone
      // never disposes the DiffEditorViewModel (or cancels its in-flight worker diff). Dispose it directly
      // right after the editor so the cancellation token fires before the deferred model disposal.
      (diff ?? side).dispose();
      diffViewModel?.dispose();
      setTimeout(() => {
        originalModel.dispose();
        modifiedModel.dispose();
      }, 0);
    };
  }, [path, original, modified, lineNumbers, sideBySide]);

  useEffect(() => {
    if (!props.offscreen) relayout.current?.();
  }, [props.offscreen]);

  // In unified mode, a removed line's draft is in Monaco's removed-lines block and can't be decorated; in
  // side-by-side mode, the original pane is a full editor so old-side drafts highlight there.
  const highlightKey = drafts
    .filter(d => d.side === 'new' || deletedFile)
    .map(d => `${d.startLine}:${d.endLine}`)
    .join(',');

  const origHighlightKey = origEditor
    ? drafts
        .filter(d => d.side === 'old')
        .map(d => `${d.startLine}:${d.endLine}`)
        .join(',')
    : '';

  useDraftHighlights(editor, highlightKey);
  useDraftHighlights(origEditor, origHighlightKey);

  // Comments and open drafts keep one zone and React root each while their key and place stay, so a half-typed
  // comment survives the parent rendering again (e.g. git status refreshes or review updates).
  const commentItems: ViewZoneItem[] = [];
  const origCommentItems: ViewZoneItem[] = [];

  for (let i = 0; i < comments.length; i++) {
    const c = comments[i]!;
    const number = props.commentNumbers?.get(c.id) ?? i + 1;
    const onOrig = Boolean(origEditor) && c.side === 'old';
    (onOrig ? origCommentItems : commentItems).push({
      key: `comment:${c.id}`,
      line: onOrig ? c.endLine : c.anchor,
      // A high ordinal puts comments after Monaco's removed-lines block when both follow the same line.
      ordinal: 100_000,
      initialHeight: 120,
      node: (
        <CommentCard
          number={number}
          comment={c}
          edits={props.commentEdits}
          onEdit={props.onEditComment}
          onDelete={() => latest.current.onDeleteComment?.(c.id)}
        />
      ),
    });
  }

  for (const d of drafts) {
    const onOrig = Boolean(origEditor) && d.side === 'old';
    (onOrig ? origCommentItems : commentItems).push({
      key: `draft:${d.key}`,
      line: onOrig ? d.endLine : d.anchor,
      ordinal: 100_001,
      initialHeight: 120,
      node: (
        <DraftCard
          label={lineLabel(d)}
          value={d.text}
          onChangeText={text => latest.current.onChangeDraft?.(d.key, text)}
          onCancel={() => latest.current.onCancelDraft?.(d.key)}
          onSubmit={text => latest.current.onAddComment?.(d.key, text)}
          onAsk={
            canAsk ? text => latest.current.onAsk?.(d.key, text) : undefined
          }
        />
      ),
    });
  }

  useViewZones(editor, commentItems);
  useViewZones(origEditor, origCommentItems);

  // Notes sit below Monaco's removed-lines block and above pending comments on the same line.
  const noteItems: ViewZoneItem[] = [];
  const origNoteItems: ViewZoneItem[] = [];

  for (const n of notes) {
    if (origEditor && n.side === 'old') {
      origNoteItems.push({
        key: n.key,
        line: n.line,
        ordinal: 50_000,
        initialHeight: 80,
        node: n.node,
      });

      continue;
    }

    const line = noteAnchor(n, wholeFile, lineChanges);
    if (line === null) continue;
    noteItems.push({
      key: n.key,
      line,
      ordinal: 50_000,
      initialHeight: 80,
      node: n.node,
    });
  }

  useViewZones(editor, noteItems);
  useViewZones(origEditor, origNoteItems);

  return (
    <div ref={frame} className="relative">
      <div
        ref={host}
        className={cn(
          'review-diff w-full',
          lineNumbers && 'review-diff-numbered',
          sideBySide && !wholeFile && 'review-diff-split',
        )}
      />
      {removedPlus && (
        <button
          type="button"
          aria-label="Comment on this removed line"
          className="review-add-float"
          style={{top: removedPlus.top + 2, left: removedPlus.left - 17}}
          onMouseDown={e => e.preventDefault()}
          onClick={() => {
            latest.current.onStartDraft?.(removedPlus.draft);
            setRemovedPlus(null);
          }}
        >
          +
        </button>
      )}
    </div>
  );
}

function useDraftHighlights(
  editor: monaco.editor.ICodeEditor | null,
  highlightKey: string,
) {
  useEffect(() => {
    if (!editor || !highlightKey) return;
    const ranges = highlightKey.split(',').map(pair => {
      const [start = 1, end = 1] = pair.split(':').map(Number);

      return {
        range: new monaco.Range(start, 1, end, 1),
        options: {
          isWholeLine: true,
          className: 'review-draft-line',
          linesDecorationsClassName: 'review-draft-gutter',
        },
      };
    });

    const highlight = editor.createDecorationsCollection(ranges);

    return () => {
      try {
        highlight.clear();
      } catch {
        // The editor was disposed first, taking its decorations with it.
      }
    };
  }, [editor, highlightKey]);
}

interface ViewZoneItem {
  key: string;
  line: number;
  ordinal: number;
  initialHeight: number;
  node: ReactNode;
}

/**
 * Keeps one Monaco view zone and React root per item while its key and anchor line stay, so state inside a card
 * (a half-typed comment or reply) survives parent re-renders.
 */
function useViewZones(
  editor: monaco.editor.ICodeEditor | null,
  items: ViewZoneItem[],
) {
  const zonesRef = useRef(
    new Map<
      string,
      {
        id: string;
        line: number;
        ordinal: number;
        root: Root;
        onHeight: (h: number) => void;
      }
    >(),
  );

  useEffect(() => {
    if (!editor) return;
    const zones = zonesRef.current;

    return () => {
      const roots = [...zones.values()].map(z => z.root);

      try {
        editor.changeViewZones(a => {
          for (const z of zones.values()) a.removeZone(z.id);
        });
      } catch {
        // The editor was disposed first, taking its zones with it.
      }

      zones.clear();
      setTimeout(() => {
        for (const root of roots) root.unmount();
      });
    };
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    const zones = zonesRef.current;
    const wanted = new Map(items.map(item => [item.key, item]));
    const stale: Root[] = [];

    editor.changeViewZones(accessor => {
      for (const [key, z] of zones) {
        const next = wanted.get(key);
        if (next && next.line === z.line && next.ordinal === z.ordinal)
          continue;
        accessor.removeZone(z.id);
        stale.push(z.root);
        zones.delete(key);
      }

      for (const item of items) {
        let z = zones.get(item.key);

        if (!z) {
          const dom = document.createElement('div');
          dom.className = 'review-zone';
          dom.dataset.line = String(item.line);

          // Clicks and keys in a card would bubble up to Monaco, which captures the pointer on press and takes keys
          // for its own shortcuts. The card's events stay with the card.
          for (const type of [
            'pointerdown',
            'mousedown',
            'mouseup',
            'click',
            'keydown',
            'keyup',
            'keypress',
          ]) {
            dom.addEventListener(type, e => e.stopPropagation());
          }

          const zone = {
            afterLineNumber: item.line,
            ordinal: item.ordinal,
            heightInPx: item.initialHeight,
            domNode: dom,
            suppressMouseDown: true,
          };

          const id = accessor.addZone(zone);

          const onHeight = (h: number) => {
            if (!h || Math.abs(h - zone.heightInPx) < 1) return;
            if (zones.get(item.key)?.id !== id) return;
            zone.heightInPx = h;
            // Avoid resizing Monaco inside the card's ResizeObserver callback.
            requestAnimationFrame(() => {
              if (zones.get(item.key)?.id === id)
                editor.changeViewZones(a => a.layoutZone(id));
            });
          };

          z = {
            id,
            line: item.line,
            ordinal: item.ordinal,
            root: createRoot(dom),
            onHeight,
          };

          zones.set(item.key, z);
        }

        z.root.render(<ZoneBox onHeight={z.onHeight}>{item.node}</ZoneBox>);
      }
    });

    if (stale.length) {
      setTimeout(() => {
        for (const root of stale) root.unmount();
      });
    }
  }, [editor, items]);
}

/**
 * The line of the shown file a note goes after. A removed line's note goes where Monaco puts the removed block, after
 * the line before the change; null while the diff isn't worked out yet.
 */
function noteAnchor(
  note: DiffNote,
  wholeFile: boolean,
  changes: readonly monaco.editor.ILineChange[] | null,
): number | null {
  if (note.side === 'new' || wholeFile) return note.line;
  if (!changes) return null;
  let offset = 0;

  for (const c of changes) {
    const added =
      c.modifiedEndLineNumber === 0
        ? 0
        : c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1;

    if (c.originalEndLineNumber === 0) {
      // A pure insertion after originalStartLineNumber.
      if (c.originalStartLineNumber < note.line) offset += added;
      continue;
    }

    if (
      note.line >= c.originalStartLineNumber &&
      note.line <= c.originalEndLineNumber
    ) {
      return c.modifiedEndLineNumber === 0
        ? c.modifiedStartLineNumber
        : c.modifiedStartLineNumber - 1;
    }

    if (c.originalEndLineNumber < note.line)
      offset +=
        added - (c.originalEndLineNumber - c.originalStartLineNumber + 1);
  }

  return note.line + offset;
}

/**
 * The comment cards and removed lines that hold the focus or an end of a native selection: Monaco hides them once
 * they're outside the editor's view, which would drop either.
 */
function heldZones(host: HTMLElement): Element[] {
  const selection = document.getSelection();
  const ends = selection?.isCollapsed
    ? []
    : [selection?.anchorNode, selection?.focusNode];

  return [document.activeElement, ...ends].flatMap(node => {
    const el = node instanceof Element ? node : node?.parentElement;
    const zone = el?.closest('.review-zone, .view-lines.line-delete');

    return zone?.hasAttribute('monaco-visible-view-zone') && host.contains(zone)
      ? [zone]
      : [];
  });
}

/**
 * Monaco 0.52 draws a unified diff's removed lines again once the original file's syntax colours are worked out, which
 * it reads on each token change. But it only marks a file done after the last of those, so when the diff landed first,
 * as for the first file of a language, the removed lines could stay uncoloured. This sends one more change then.
 */
function announceTokenized(model: monaco.editor.ITextModel) {
  const {tokenization} = model as unknown as {
    tokenization: {
      backgroundTokenizationState: number;
      onDidChangeTokens(listener: () => void): monaco.IDisposable;
      _emitModelTokensChangedEvent(e: object): void;
    };
  };

  const done = () => tokenization.backgroundTokenizationState === 2;

  // Goes with the model.
  tokenization.onDidChangeTokens(() => {
    if (done()) return;
    queueMicrotask(() => {
      if (done() && !model.isDisposed())
        tokenization._emitModelTokensChangedEvent({
          semanticTokensApplied: false,
          ranges: [],
        });
    });
  });
}

/** The nearest ancestor that scrolls vertically. */
function scrollParent(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const {overflowY} = getComputedStyle(p);
    if (overflowY === 'auto' || overflowY === 'scroll') return p;
  }

  return document.scrollingElement as HTMLElement | null;
}

/** The part of a native selection inside a removed-lines block, as the code it shows. */
function removedText(
  block: Element,
  range: Range,
  lines: number[] | undefined,
): string {
  const offsetIn = (row: Element, node: Node, offset: number) => {
    const r = document.createRange();
    r.setStart(row, 0);
    r.setEnd(node, offset);

    return r.toString().length;
  };

  let out = '';
  let prev: number | null = null;
  [...block.children].forEach((row, i) => {
    if (!range.intersectsNode(row)) return;
    const text = row.textContent ?? '';
    const start = row.contains(range.startContainer)
      ? offsetIn(row, range.startContainer, range.startOffset)
      : 0;

    const end = row.contains(range.endContainer)
      ? offsetIn(row, range.endContainer, range.endOffset)
      : text.length;

    // Rows of one wrapped line join up; without the line map each row is its own line.
    const line = lines?.[i] ?? -1 - i;
    if (prev !== null && line !== prev) out += '\n';
    out += text.slice(start, end);
    prev = line;
  });

  return out.replace(/\u00a0/g, ' ');
}

/** Reports its height so the zone it sits in grows and shrinks with it. */
function ZoneBox({
  onHeight,
  children,
}: {
  onHeight: (h: number) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const observer = new ResizeObserver(() => onHeight(el.offsetHeight));
    observer.observe(el);
    onHeight(el.offsetHeight);

    return () => observer.disconnect();
  }, [onHeight]);

  return (
    <div ref={ref} className="bg-code-bg py-2.5 pr-4 pl-3 type-body text-ink">
      <div className="max-w-[720px]">{children}</div>
    </div>
  );
}

function CommentCard({
  number,
  comment,
  edits,
  onEdit,
  onDelete,
}: {
  number: number;
  comment: ReviewComment;
  edits?: ReviewApi['commentEdits'];
  onEdit?: (id: string, text: string) => void;
  onDelete: () => void;
}) {
  if (edits && onEdit && edits.get(comment.id) !== undefined) {
    return <CommentEditor comment={comment} edits={edits} onEdit={onEdit} />;
  }

  return (
    <div className="w-fit min-w-[min(320px,100%)] max-w-[min(560px,100%)] overflow-hidden rounded-[14px] border border-hairline bg-surface-card">
      <div className="flex items-start gap-2.5 px-3 py-2.5">
        <div className="mt-[1px]">
          <CommentPin n={number} />
        </div>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
          <p className="max-h-[240px] max-w-[62ch] overflow-y-auto type-small leading-snug wrap-anywhere whitespace-pre-wrap text-ink">
            {comment.text}
          </p>
          <div className="flex flex-wrap items-center gap-1.5">
            <span className={cn(QUOTE_TAG, 'font-mono text-[11px]')}>
              {lineLabel(comment)}
            </span>
            <span className="inline-flex items-center gap-1 type-caption text-muted-soft">
              <span className="size-1.5 rounded-full bg-warning-ink" />
              Pending
            </span>
          </div>
        </div>
        <div className="flex shrink-0 gap-0.5">
          {edits && onEdit && (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Edit comment"
              title="Edit comment"
              className="rounded-full text-muted-soft hover:text-ink"
              onClick={() => edits.start(comment)}
            >
              <PencilIcon className="size-3" />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Delete comment"
            title="Delete comment"
            className="rounded-full text-muted-soft hover:text-error-ink"
            onClick={onDelete}
          >
            <XIcon className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}

function CommentEditor({
  comment,
  edits,
  onEdit,
}: {
  comment: ReviewComment;
  edits: ReviewApi['commentEdits'];
  onEdit: (id: string, text: string) => void;
}) {
  const {id} = comment;
  const text = useSyncExternalStore(edits.subscribe, () => edits.get(id));
  if (text === undefined) return null;

  return (
    <DraftCard
      editing
      label={lineLabel(comment)}
      value={text}
      onChangeText={next => edits.change(id, next)}
      onCancel={() => edits.cancel(id)}
      onSubmit={next => onEdit(id, next)}
    />
  );
}

function DraftCard({
  editing,
  label,
  value,
  onChangeText,
  onCancel,
  onSubmit,
  onAsk,
}: {
  label: string;
  value: string;
  editing?: boolean;
  onChangeText: (text: string) => void;
  onCancel: () => void;
  onSubmit: (text: string) => void;
  onAsk?: (text: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const text = editing ? value : draft;
  const ref = useRef<HTMLTextAreaElement>(null);
  const focusOnMount = useRef(!!editing || value === '');

  useEffect(() => {
    const field = ref.current;
    if (!focusOnMount.current || !field) return;
    field.focus();
    if (editing)
      field.setSelectionRange(field.value.length, field.value.length);
  }, [editing]);

  const submit = () => text.trim() && onSubmit(text.trim());

  return (
    // Styled like the new-thread composer: a soft rounded box that only darkens its border on focus.
    <div className="flex flex-col gap-1 max-w-2xl rounded-lg border border-hairline bg-surface p-3 transition-[border-color] duration-(--duration-fast) ease-(--ease-out) focus-within:border-hairline-strong/30">
      <textarea
        ref={ref}
        aria-label={editing ? 'Edit comment' : undefined}
        value={text}
        rows={2}
        placeholder={
          onAsk
            ? `Comment on ${label.toLowerCase()}, or ask about it…`
            : `Comment on ${label.toLowerCase()}…`
        }
        className="block max-h-[240px] min-h-[44px] w-full resize-none overflow-y-auto bg-transparent text-ink outline-none placeholder:text-muted-soft [field-sizing:content]"
        onChange={e => {
          const next = e.target.value;
          if (!editing) setDraft(next);
          onChangeText(next);
        }}
        onKeyDown={e => {
          if (isShortcut('submit-field', e)) submit();
          if (e.key === 'Escape') onCancel();
        }}
      />
      <div className="flex items-center gap-1.5">
        <span className="type-caption text-muted-soft">
          {shortcutHint('submit-field', '↵')} to {editing ? 'save' : 'add'} ·
          Esc to cancel
        </span>
        <Button
          variant="ghost"
          size="sm"
          className="ml-auto rounded-full text-muted-ink"
          onClick={onCancel}
        >
          Cancel
        </Button>
        {onAsk && (
          <Button
            variant="outline"
            size="sm"
            className="rounded-full px-3.5"
            disabled={!text.trim()}
            title="Get an answer here, without sending anything to the agent"
            onClick={() => text.trim() && onAsk(text.trim())}
          >
            Ask
          </Button>
        )}
        <Button
          size="sm"
          className="rounded-full px-3.5"
          disabled={!text.trim()}
          onClick={submit}
        >
          {editing ? 'Save' : 'Add comment'}
        </Button>
      </div>
    </div>
  );
}
