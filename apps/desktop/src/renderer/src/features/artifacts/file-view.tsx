import type {FileArtifact} from '@n8n-werk/protocol/host-api/artifacts';
import type {Checkout} from '@n8n-werk/protocol/host-api/inputs';
import type {FileDiff} from '@n8n-werk/protocol/host-api/types';
import {cn} from 'cn';
import {
  Code2Icon,
  Columns2Icon,
  ExternalLinkIcon,
  FileTextIcon,
  FolderOpenIcon,
  GitCompareIcon,
  RotateCcwIcon,
  RotateCwIcon,
  TriangleAlertIcon,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import {type MarkdownBase, parentDir} from '@/components/file-paths';
import {Markdown} from '@/components/markdown';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  ReviewMenu,
  type ReviewMenuProps,
  ViewedToggle,
} from '@/features/changes/changes-page';
import {DiffLayoutToggle} from '@/features/changes/diff-layout';
import {
  CompareEditor,
  DiffViewer,
  FileEditor,
} from '@/features/changes/lazy-viewers';
import {LineStat} from '@/features/changes/source-control';
import {useDiffLayout} from '@/features/changes/use-diff-layout';
import {deferred} from '@/lib/deferred';
import {host, local as localApi, previewSrc} from '@/lib/host';
import {shortcutHint} from '@/lib/shortcuts';

import {
  changedLines,
  draftAgainst,
  getDraft,
  setDraft,
  useDraft,
} from './file-drafts';
import {ArtifactIcon, IconButton} from './parts';
import {tabDiffKey, tabDiffs} from './tab-diffs';
import type {FileTab} from './use-file-tabs';

/** The diff a tab showed last, kept across remounts; none for a tab that isn't a diff. */
const lastDiff = (key: string | null): FileDiff | null =>
  key ? (tabDiffs.get(key) ?? null) : null;

const DocEditor = deferred(
  () => import('./doc-editor/doc-editor').then(m => m.DocEditor),
  () => <div className="size-full bg-surface" />,
);

const isRichMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);
const isMdx = (path: string) => /\.mdx$/i.test(path);
const isMarkdown = (path: string) => isRichMarkdown(path) || isMdx(path);

type Rendered = 'rendered' | 'split' | 'source';

/** A word in the bar about what just happened, gone after a moment. */
type Note = 'saved' | 'updated' | null;

/** What a new file's tab shows until it's on disk: an empty text file at its path ("folder-name/rest"). */
function blankFile(path: string, text = ''): FileArtifact {
  const cut = path.indexOf('/');

  return {
    type: 'text',
    folder: cut < 0 ? '' : path.slice(0, cut),
    relative: path.slice(cut + 1),
    text,
  };
}

/**
 * A project file open in its own tab: Markdown rendered (or as source), an HTML page live in a sandbox like a
 * preview, an image as itself, and code (or Markdown's source) in the editor, where it can be changed and saved.
 *
 * It's read when the tab opens, when it comes to the front, on Reload and whenever the agent edits a file: a file
 * with no unsaved edits takes the agent's changes as they come. One with unsaved edits keeps them and asks which
 * version to keep, and can't be saved over the agent's until one is picked.
 *
 * A new file the user named has a draft marked `created` and nothing on disk: the tab opens empty in the editor and
 * the first save creates it. If the agent makes the same file first, the user picks which version to keep.
 *
 * A diff tab shows the file's uncommitted changes, or what the branch committed to it, instead.
 */
export function FileView({
  tab,
  jump,
  clearJump,
  at,
  version,
  scope,
  active,
  focused,
  pulse,
  askClose,
  reviewMenu,
  onBack,
  onClose,
  onCancelClose,
  onCreated,
  onShowFolder,
}: {
  tab: FileTab;
  jump: {line: number} | null;
  clearJump: () => void;
  /** The thread, or the checkout with no thread yet, whose folders a diff tab's file is in. */
  at: Checkout | null;
  /** Bumps when the app changed git's index or HEAD, so the tab reads its file or diff again. */
  version: number;
  reviewMenu?: ReviewMenuProps;
  /** The thread the tab belongs to: its unsaved edits are kept under it. */
  scope: string;
  active: boolean;
  /** It has the keyboard too: with the thread area split, a tab in front of another pane doesn't. */
  focused: boolean;
  /** Changes whenever the agent edits a file, so the tab can check whether this one changed. */
  pulse: number;
  /** Closing was asked for while the file had unsaved edits: ask whether to save them. */
  askClose: boolean;
  /** Brings the conversation to the front, leaving the tab open. */
  onBack: () => void;
  onClose: () => void;
  onCancelClose: () => void;
  /** A new file was saved for the first time: it's on disk now. */
  onCreated?: (path: string) => void;
  /** Shows a folder ("folder-name/rest") open in the file tree; absent where there's no tree (a cloud thread). */
  onShowFolder?: (path: string) => void;
}) {
  // A new file has nothing to read yet; its tab starts on an empty one, in the editor (a Markdown file's source).
  const [read, setFile] = useState<FileArtifact | null>(() =>
    getDraft(scope, tab.path)?.created ? blankFile(tab.path) : null,
  );

  // A diff tab mounted again, e.g. back from another project, shows its last diff at once while it reads it again.
  const diffKey = tab.diff && at ? tabDiffKey(at, tab.id) : null;
  const [diffEntry, setDiffEntry] = useState<{
    key: string | null;
    diff: FileDiff | null;
  }>(() => ({key: diffKey, diff: lastDiff(diffKey)}));

  // Only this tab's diff in this checkout: the same tab in another thread has its own.
  const diff = diffEntry.key === diffKey ? diffEntry.diff : lastDiff(diffKey);

  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const review = reviewMenu?.review;
  const [diffLayout, setDiffLayout] = useDiffLayout();
  const [view, setView] = useState<Rendered>(() =>
    getDraft(scope, tab.path)?.created ? 'source' : 'rendered',
  );

  const [note, setNote] = useState<Note>(null);
  const [flash, setFlash] = useState<{start: number; end: number}[]>([]);
  const [comparing, setComparing] = useState(false);

  // The same tab shows the file in another thread that has it open too, with edits of its own.
  const [shownScope, setShownScope] = useState(scope);

  if (shownScope !== scope) {
    setShownScope(scope);
    setSaveError(null);
    setComparing(false);
  }

  const [busy, setBusy] = useState(false);
  const [reloadGen, setReloadGen] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const draft = useDraft(scope, tab.path);

  // Unsaved edits always stay in the editor, whatever became of the file on disk.
  const file: FileArtifact | null =
    draft && !tab.diff && read?.type !== 'text'
      ? blankFile(tab.path, draft.base)
      : read;

  // Keep HTML in source mode after consuming the jump, including on subsequent refreshes.
  const htmlSource =
    /\.html?$/i.test(tab.path) && (view === 'source' || !!jump || !!draft);

  function changeView(next: Rendered) {
    // A newly mounted editor must not replay the previous highlight.
    setFlash([]);
    setView(next);
  }

  // Read in effects and callbacks without re-subscribing them on every keystroke.
  const latest = useRef({read, file, draft, diff});
  useLayoutEffect(() => {
    latest.current = {read, file, draft, diff};
  });

  // Counts saves: a read begun before the last save may have seen the file before it, so what it got is dropped.
  const saves = useRef(0);
  // What the user typed last since the save that is running began.
  const typed = useRef<string | null>(null);

  const local = localApi();

  /** Reads the file again: fresh on a new tab or Reload, or checking for the agent's changes (`quiet`). */
  const load = useCallback(
    (quiet = false, onDone?: () => void, line?: number) => {
      let live = true;

      const stop = () => {
        live = false;
      };

      const saved = saves.current;
      const current = () => live && saved === saves.current;

      if (tab.diff && at) {
        const key = tabDiffKey(at, tab.id);

        host.getFileDiff(at, tab.path, tab.diff, tab.base).then(
          d => {
            if (!current()) return;
            onDone?.();

            // A binary file has no lines to show or count: a notice stands in, as for a file that can't be shown.
            if (d.binary) {
              tabDiffs.set(key, null);
              setDiffEntry({key, diff: null});
              setError("Binary file changed; there's no text diff to show.");

              return;
            }

            // Keep the shown object when the diff hasn't changed so DiffViewer doesn't tear down and rebuild Monaco.
            const was = latest.current.diff;
            const next =
              was &&
              was.original === d.original &&
              was.modified === d.modified &&
              was.additions === d.additions &&
              was.deletions === d.deletions &&
              was.stamp === d.stamp
                ? was
                : d;

            tabDiffs.set(key, next);
            setDiffEntry(prev =>
              prev.key === key && prev.diff === next ? prev : {key, diff: next},
            );

            setError(null);
          },
          (err: Error) => {
            if (!current()) return;
            onDone?.();
            setError(err.message);
          },
        );

        return stop;
      }

      const mode = htmlSource ? 'source' : undefined;
      host.readFile(tab.path, mode).then(
        f => {
          if (!current()) return;
          onDone?.();
          setError(null);

          if (line && f.type === 'text') {
            setView('source');
            setFlash([{start: line, end: line}]);
          }

          const {read: was, draft: d} = latest.current;

          // With unsaved edits, however the file came to be read again: the same text is simply taken, another is one
          // to pick from. So is a new file's that's on disk before the user saved it: the agent made it too.
          if (d && f.type === 'text') {
            const next = draftAgainst(d, f.text);
            setFile(f);
            if (next?.theirs !== undefined) setSaveError(null);
            if (next && next.theirs === d.theirs) return;
            if (next?.theirs === undefined) setComparing(false);
            setDraft(scope, tab.path, next);
            if (next && d.theirs !== undefined) setNote('updated');

            return;
          }

          // Something that can't be edited took its place: there's no version to pick, and only an empty new file is
          // nothing to keep.
          if (d) {
            const empty = d.created && !d.text;
            setDraft(scope, tab.path, empty ? null : {...d, theirs: undefined});
            setComparing(false);
          }

          if (f.type !== 'text' || !quiet || was?.type !== 'text') {
            setFile(f);

            return;
          }

          const lines = changedLines(was.text, f.text);
          if (!lines) return;
          setFile(f);
          if (!line) setFlash([lines]);
          setNote('updated');
        },
        (err: Error) => {
          if (!current()) return;
          onDone?.();
          const d = latest.current.draft;

          // The agent's version went with the file: that leaves nothing to pick.
          if (d?.theirs !== undefined) {
            setDraft(scope, tab.path, {...d, theirs: undefined});
            setComparing(false);
          }

          if (!d?.created) {
            setError(err.message);

            return;
          }

          // A new file not on disk (yet, or again: the agent made it and removed it).
          setError(null);
          setFile(blankFile(tab.path));
        },
      );

      return stop;
    },
    [tab.id, tab.path, tab.diff, tab.base, at, scope, htmlSource],
  );

  // Only reload while this tab is active; hidden tabs stay mounted in ThreadTabDeck so skipping them avoids
  // running git/fs reads on every 3s checkout-watch tick for every background tab.
  const synced = useRef<{
    load: typeof load;
    version: number;
    pulse: number;
    loaded: boolean;
    wasActive: boolean;
  }>({load, version, pulse, loaded: false, wasActive: false});

  useEffect(() => {
    if (!active) {
      synced.current.wasActive = false;

      return;
    }

    const prev = synced.current;
    const needRead =
      !prev.loaded || prev.load !== load || prev.version !== version;

    const needCheck = !prev.wasActive || prev.pulse !== pulse;

    if (!needRead && !needCheck && !jump) return;

    // Read before jumping, even in an open tab: the checkout may have changed while it was hidden.
    return load(
      !needRead,
      () => {
        synced.current = {load, version, pulse, loaded: true, wasActive: true};
        if (jump) clearJump();
      },
      jump?.line,
    );
  }, [active, load, version, pulse, jump, clearJump]);

  // Unless something in the tab has it already (a new file's editor).
  useEffect(() => {
    if (focused && !root.current?.contains(document.activeElement))
      root.current?.focus();
  }, [focused]);

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 2500);

    return () => clearTimeout(t);
  }, [note]);

  const text = file?.type === 'text' ? file.text : null;
  const shown = draft?.text ?? text;
  const dirty = !!draft && (draft.text !== draft.base || !!draft.created);
  const created = !!draft?.created;
  const conflict = draft?.theirs !== undefined;
  const richMarkdown = file?.type === 'text' && isRichMarkdown(file.relative);
  const markdown = file?.type === 'text' && isMarkdown(file.relative);
  const fileFolder = file?.type === 'text' ? file.folder : undefined;
  const fileRelative = file?.type === 'text' ? file.relative : undefined;
  const markdownBase = useMemo<MarkdownBase | undefined>(
    () =>
      markdown && fileRelative !== undefined
        ? {
            folder: fileFolder || undefined,
            dir: parentDir(fileRelative),
            cacheKey: `${scope}:${reloadGen}`,
          }
        : undefined,
    [markdown, fileFolder, fileRelative, scope, reloadGen],
  );

  const edit = useCallback(
    (next: string) => {
      const {file: f, draft: d} = latest.current;
      if (f?.type !== 'text') return;
      setDraft(scope, tab.path, {...d, base: d?.base ?? f.text, text: next});
      typed.current = next;
      if (!d) setSaveError(null);
      setNote(null);
    },
    [scope, tab.path],
  );

  /**
   * Writes the draft, over what the file held when the edits began (or over the agent's version, to keep the user's).
   * If the file changed again since, nothing is written and the user is asked to pick.
   */
  const save = useCallback(
    async (over?: string) => {
      const {file: f, draft: d} = latest.current;
      if (f?.type !== 'text' || !d || busy) return false;
      // Saving would overwrite the agent's changes: one version has to be picked first.
      if (d.theirs !== undefined && over === undefined) return false;
      setBusy(true);
      typed.current = null;

      try {
        // Once the user has been told the file is gone, saving puts it back.
        const gone = !!(error ?? saveError) && !(await host.findFile(tab.path));

        // A new file is created, never written over one that's there by now (null: only if nothing is).
        const result = await host.saveFile(
          tab.path,
          d.text,
          gone ? null : (over ?? (d.created ? null : d.base)),
        );

        setSaveError(null);

        setError(null);
        // The user may have gone on typing, and a read may have seen the file, while it was written.
        const now = getDraft(scope, tab.path);

        if (!result.saved) {
          setFile({...f, text: result.text});
          const next = now ? draftAgainst(now, result.text) : null;
          setDraft(scope, tab.path, next);
          if (next?.theirs === undefined) setComparing(false);

          return false;
        }

        saves.current++;
        setFile({...f, text: d.text});
        setDraft(scope, tab.path, {
          base: d.text,
          text: now?.text ?? typed.current ?? d.text,
        });

        setComparing(false);
        setNote('saved');
        if (d.created || gone) onCreated?.(tab.path);

        return true;
      } catch (err) {
        setSaveError((err as Error).message);

        return false;
      } finally {
        setBusy(false);
      }
    },
    [busy, error, saveError, scope, tab.path, onCreated],
  );

  const keepMine = () => {
    if (draft?.theirs !== undefined) void save(draft.theirs);
  };

  const takeTheirs = () => {
    const {file: f, draft: d} = latest.current;
    if (f?.type !== 'text' || d?.theirs === undefined) return;
    const lines = changedLines(d.text, d.theirs);
    setFile({...f, text: d.theirs});
    setDraft(scope, tab.path, null);
    setComparing(false);
    if (lines) setFlash([lines]);
    // The agent's new file is the one kept: it's on disk.
    if (d.created) onCreated?.(tab.path);
  };

  const revert = () => {
    setDraft(scope, tab.path, null);
    setComparing(false);
  };

  const draftError =
    draft && !tab.diff
      ? (saveError ??
        error ??
        (read && read.type !== 'text'
          ? "What's at this path no longer opens as text."
          : null))
      : null;

  let body: React.ReactNode = null;

  if (error && (!draft || tab.diff)) {
    body = <Notice>{error}</Notice>;
  } else if (tab.diff) {
    // The editor grows to fit the diff, so the tab scrolls. Reserve the scrollbar gutter so mounting a tall diff
    // doesn't narrow the container by a scrollbar width and trigger a second word-wrap pass, and keep the surface
    // backdrop up while the diff loads so the pane doesn't flash from surface-soft to surface.
    body = (
      <div className="size-full overflow-y-auto bg-surface [scrollbar-gutter:stable]">
        {diff && (
          <DiffViewer
            path={tab.path}
            comments={review?.comments.filter(
              c =>
                c.path === tab.path &&
                ((!c.stage && tab.diff !== 'branch') ||
                  (c.stage === tab.diff && c.base === tab.base)),
            )}
            drafts={review?.drafts.filter(
              d =>
                d.path === tab.path &&
                d.stage === tab.diff &&
                d.base === tab.base,
            )}
            onStartDraft={
              review
                ? d =>
                    review.startDraft(tab.path, {
                      ...d,
                      stage: tab.diff,
                      base: tab.base,
                    })
                : undefined
            }
            onChangeDraft={review?.changeDraft}
            onCancelDraft={review?.cancelDraft}
            onAddComment={review?.addComment}
            commentEdits={review?.commentEdits}
            onEditComment={review?.updateComment}
            onDeleteComment={review?.removeComment}
            original={diff.original}
            modified={diff.modified}
            sideBySide={diffLayout === 'split'}
          />
        )}
      </div>
    );
  } else if (!file) {
    body = null;
  } else if (file.type === 'unsupported' && file.dir) {
    // A folder has nothing to show in a tab: its files are in the tree, which this says how to get to.
    const name = file.relative.split('/').pop() || file.folder;
    body = (
      <div className="flex size-full flex-col items-center justify-center gap-2 p-6 text-center">
        <FolderOpenIcon size={20} className="text-muted-soft" />
        <p className="type-small font-medium text-ink">{name} is a folder</p>
        <p className="type-caption text-muted-ink">
          {onShowFolder
            ? 'Its files are listed in Files, in the right panel. Pick one to open it here.'
            : 'Open one of its files from the chat to see it here.'}
        </p>
        {onShowFolder && (
          <Button
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() =>
              onShowFolder(
                file.relative ? `${file.folder}/${file.relative}` : file.folder,
              )
            }
          >
            Show in Files
          </Button>
        )}
      </div>
    );
  } else if (file.type === 'unsupported') {
    body = <Notice>{file.reason}</Notice>;
  } else if (file.type === 'image') {
    body = (
      <div className="flex size-full items-center justify-center overflow-auto p-6">
        <img
          src={file.url}
          alt={file.relative}
          className="max-h-full max-w-full rounded-[8px] bg-white shadow-(--shadow-md) ring-1 ring-hairline-soft"
        />
      </div>
    );
  } else if (file.type === 'html') {
    body = (
      <div className="size-full px-2 pt-1 pb-3 sm:px-10 sm:pb-4">
        <iframe
          title={file.relative}
          src={previewSrc(file.url)}
          // No allow-same-origin: the page gets an opaque origin, so it can't touch the app.
          sandbox="allow-scripts allow-forms"
          className="block size-full rounded-[10px] border-0 bg-white shadow-(--shadow-md) ring-1 ring-hairline-soft"
        />
      </div>
    );
  } else if (file.type === 'pdf') {
    // Unsandboxed, since Chromium won't show its viewer in a sandboxed frame; the PDF itself runs no code.
    body = (
      <div className="size-full px-2 pt-1 pb-3 sm:px-10 sm:pb-4">
        <iframe
          title={file.relative}
          src={previewSrc(file.url)}
          className="block size-full rounded-[10px] border-0 bg-surface shadow-(--shadow-md) ring-1 ring-hairline-soft"
        />
      </div>
    );
  } else if (file.type === 'video') {
    body = (
      <div className="flex size-full items-center justify-center p-6">
        <video
          src={previewSrc(file.url)}
          controls
          className="max-h-full max-w-full rounded-[8px] bg-black shadow-(--shadow-md)"
        >
          {/* A project file, which comes with no captions. */}
          <track kind="captions" />
        </video>
      </div>
    );
  } else if (file.type === 'audio') {
    body = (
      <div className="flex size-full items-center justify-center p-6">
        <audio src={previewSrc(file.url)} controls className="w-full max-w-xl">
          <track kind="captions" />
        </audio>
      </div>
    );
  } else if (richMarkdown && view === 'rendered' && !comparing) {
    body = (
      <DocEditor
        path={tab.path}
        value={shown ?? file.text}
        markdownBase={markdownBase}
        showOutline
        autoFocus={focused && created}
        onChange={edit}
        onSave={() => void save()}
      />
    );
  } else if (richMarkdown && view === 'split' && !comparing) {
    body = (
      <div className="grid size-full grid-cols-2 divide-x divide-hairline-soft">
        <div className="relative min-w-0 overflow-hidden bg-surface">
          <DocEditor
            path={tab.path}
            value={shown ?? file.text}
            markdownBase={markdownBase}
            showOutline={false}
            onChange={edit}
            onSave={() => void save()}
          />
        </div>
        <div className="relative min-w-0 overflow-hidden bg-surface">
          <FileEditor
            path={file.relative}
            value={shown ?? file.text}
            onChange={edit}
            onSave={() => void save()}
            flash={flash}
          />
        </div>
      </div>
    );
  } else if (markdown && view === 'rendered' && !comparing) {
    body = (
      <div className="size-full overflow-y-auto">
        <article className="mx-auto max-w-3xl px-4 pt-4 pb-16 sm:px-10">
          <Markdown text={shown ?? file.text} base={markdownBase} />
        </article>
      </div>
    );
  } else if (conflict && comparing && draft) {
    body = (
      <div className="size-full overflow-hidden bg-surface">
        <CompareEditor
          path={file.relative}
          theirs={draft.theirs!}
          mine={draft.text}
          onChange={edit}
          onSave={keepMine}
        />
      </div>
    );
  } else {
    body = (
      <div className="size-full overflow-hidden bg-surface">
        <FileEditor
          path={file.relative}
          value={shown ?? file.text}
          onChange={edit}
          onSave={() => void save()}
          flash={flash}
          autoFocus={focused && created}
        />
      </div>
    );
  }

  return (
    <div
      ref={root}
      tabIndex={-1}
      role="tabpanel"
      aria-label={tab.title}
      onKeyDown={e => {
        // The editor's own Escape (closing find, a suggestion) comes first.
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onBack();
      }}
      className="absolute inset-0 flex flex-col bg-surface outline-none"
    >
      {/* The tab names the file and closes it; this bar says where it lives and what can be done with it. */}
      <div className="flex h-11 shrink-0 items-center gap-3 border-b border-hairline-soft px-4">
        <span
          className="min-w-0 truncate type-small text-muted-ink"
          title={file ? `${file.folder}/${file.relative}` : undefined}
        >
          {file?.relative ?? tab.path}
        </span>
        {tab.diff && diff && (
          <LineStat
            additions={diff.additions}
            deletions={diff.deletions}
            className="type-caption"
          />
        )}
        <span className="flex-1" />
        {tab.diff && (
          <DiffLayoutToggle layout={diffLayout} onChange={setDiffLayout} />
        )}
        {tab.diff && reviewMenu && (
          <>
            {diff && (
              <ViewedToggle
                viewed={reviewMenu.review.isViewed(tab.path, diff)}
                onToggle={() => reviewMenu.review.toggleViewed(tab.path, diff)}
              />
            )}
            <ReviewMenu key={reviewMenu.review.threadId} {...reviewMenu} />
          </>
        )}
        {created && !conflict && !note && (
          <span className="shrink-0 type-caption text-muted-soft">
            New file · not on disk until you save
          </span>
        )}
        {note && (
          <span className="shrink-0 type-caption text-muted-soft">
            {note === 'saved' ? 'Saved' : 'Updated by the agent'}
          </span>
        )}
        {richMarkdown && !comparing && (
          <Segmented
            options={[
              {value: 'rendered', label: 'Document', icon: FileTextIcon},
              {value: 'split', label: 'Split', icon: Columns2Icon},
              {value: 'source', label: 'Source', icon: Code2Icon},
            ]}
            value={view}
            onChange={changeView}
          />
        )}
        {markdown && !richMarkdown && !comparing && (
          <Segmented
            options={[
              {value: 'rendered', label: 'Preview'},
              {value: 'source', label: 'Source'},
            ]}
            value={view === 'split' ? 'rendered' : view}
            onChange={changeView}
          />
        )}
        {dirty && !conflict ? (
          <>
            {/* A new file has nothing to go back to: closing it without saving drops it. */}
            {!created && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={revert}
              >
                <RotateCcwIcon size={13} />
                Revert
              </Button>
            )}
            <Button size="sm" disabled={busy} onClick={() => void save()}>
              Save
              <span className="font-normal opacity-60">
                {shortcutHint('save-file')}
              </span>
            </Button>
          </>
        ) : (
          !dirty && (
            <>
              <IconButton
                label="Reload"
                onClick={() => {
                  setReloadGen(g => g + 1);
                  load();
                }}
                className="size-7"
              >
                <RotateCwIcon size={14} />
              </IconButton>
              {local && (
                <IconButton
                  label="Open in default app"
                  onClick={() =>
                    void local
                      .openFile(tab.path, 'default')
                      .catch((err: Error) => console.error(err.message))
                  }
                  className="size-7"
                >
                  <ExternalLinkIcon size={14} />
                </IconButton>
              )}
            </>
          )
        )}
      </div>

      {/* Like a conflicted file's header on the Conflicts page: a warning, why, then the sides as equal outline buttons. */}
      {conflict && (
        <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-y border-hairline bg-surface px-4 py-1.5">
          <TriangleAlertIcon size={14} className="shrink-0 text-warning-ink" />
          <span className="min-w-0 flex-1 type-small text-muted-ink">
            {created
              ? 'The agent created this file while you were writing it.'
              : 'The agent changed this file while you were editing it.'}
          </span>
          <span className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              className="aria-pressed:bg-selected"
              aria-pressed={comparing}
              onClick={() => setComparing(c => !c)}
            >
              <GitCompareIcon size={13} />
              Compare
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              title="Drop your edits and take the agent's version"
              onClick={takeTheirs}
            >
              Use the agent's
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              title="Save your version over the agent's"
              onClick={keepMine}
            >
              Keep mine
            </Button>
          </span>
        </div>
      )}

      {draftError && (
        <div
          role="alert"
          className="flex min-h-11 shrink-0 items-center gap-2 border-y border-hairline bg-surface px-4 py-1.5"
        >
          <TriangleAlertIcon size={14} className="shrink-0 text-warning-ink" />
          <span className="min-w-0 flex-1 type-small text-muted-ink">
            {draftError} Your unsaved edits are still here.
          </span>
        </div>
      )}

      <div className="relative min-h-0 flex-1">{body}</div>

      <Dialog open={askClose} onOpenChange={open => !open && onCancelClose()}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Save changes to {tab.title}?</DialogTitle>
            <DialogDescription>
              {conflict
                ? created
                  ? 'The agent created it too. Your text is lost if you close it now.'
                  : 'The agent changed it too. Your edits are lost if you close it now.'
                : created
                  ? "It isn't on disk yet: closing without saving leaves nothing behind."
                  : 'Your edits are lost if you close it without saving.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={onCancelClose}>
              Cancel
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setDraft(scope, tab.path, null);
                onClose();
              }}
            >
              Don't save
            </Button>
            {!conflict && (
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void save().then(ok => (ok ? onClose() : onCancelClose()))
                }
              >
                Save
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Two or more views of one thing, like the Markdown bar's Preview and Source. */
function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: {value: T; label: string; icon?: typeof FileTextIcon}[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="inline-flex h-[30px] shrink-0 items-center gap-0.5 rounded-(--radius-control) border border-hairline-soft bg-floor/80 p-0.5">
      {options.map(o => {
        const active = o.value === value;
        const Icon = o.icon;

        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className={cn(
              'inline-flex h-full cursor-pointer items-center gap-1.5 rounded-[calc(var(--radius-control)-3px)] px-2.5 type-caption outline-none transition-[background-color,color,box-shadow] duration-(--duration-fast) ease-(--ease-out) focus-visible:outline-2 focus-visible:outline-focus-ring',
              active
                ? 'bg-selected font-medium text-ink ring-1 ring-inset ring-hairline shadow-(--shadow-card-edge)'
                : 'text-muted-soft hover:bg-floor-hover hover:text-ink',
            )}
          >
            {Icon && (
              <Icon
                size={12.5}
                className={active ? 'text-ink' : 'text-muted-soft'}
              />
            )}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

/** The tab the file explorer opens before a file is picked: it says what to do, and the picked file takes its place. */
export function PickFileView({
  focused,
  onBack,
}: {
  /** In front of its pane, and it has the keyboard. */
  focused: boolean;
  /** Brings the conversation to the front, leaving the tab open. */
  onBack: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (focused) root.current?.focus();
  }, [focused]);

  return (
    <div
      ref={root}
      tabIndex={-1}
      role="tabpanel"
      aria-label="Pick a file"
      onKeyDown={e => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        onBack();
      }}
      className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-surface-soft p-6 text-center outline-none"
    >
      <ArtifactIcon kind="explorer" size={20} className="text-muted-soft" />
      <p className="type-small font-medium text-ink">
        Pick a file in the explorer
      </p>
      <p className="type-caption text-muted-ink">It opens here.</p>
    </div>
  );
}

function Notice({children}: {children: React.ReactNode}) {
  return (
    <div className="flex size-full items-center justify-center p-6 text-center type-small text-muted-ink">
      {children}
    </div>
  );
}
