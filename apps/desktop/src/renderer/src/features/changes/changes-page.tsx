import type {MessageIntent} from '@n8n-werk/protocol';
import type {PostPrReviewInput} from '@n8n-werk/protocol/host-api/inputs';
import type {ReviewAsk} from '@n8n-werk/protocol/host-api/review';
import type {
  BranchPr,
  PostPrReviewResult,
  PrReviewEvent,
} from '@n8n-werk/protocol/host-api/types';
import {
  AlertTriangleIcon,
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsDownUpIcon,
  ChevronsUpDownIcon,
  CircleCheckIcon,
  CircleIcon,
  ExternalLinkIcon,
  FileDiffIcon,
  FileTextIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  GitPullRequestIcon,
  LoaderIcon,
  SparklesIcon,
  XIcon,
} from 'lucide-react';
import {
  type FormEvent,
  type ReactNode,
  type RefObject,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import {useStoredState} from '@/app/use-stored-state';
import {CopyButton} from '@/components/copy-button';
import {scrollParent} from '@/components/scroll-row-into-view';
import {Button} from '@/components/ui/button';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {useArtifacts} from '@/features/artifacts/context';
import {CommentPin, QUOTE_TAG} from '@/features/comments/comment-pin';
import {WithSplitMenu} from '@/features/panes';
import {useStableCallback} from '@/lib/hooks';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {notify} from '@/lib/notify';
import {isShortcut, shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {AgentReview} from './agent-review';

const EMPTY_COMMENTS: ReviewApi['comments'] = [];
const EMPTY_DRAFTS: ReviewApi['drafts'] = [];
import {anchor} from './anchors';
import {AskCard} from './ask-card';
import {OpenablePath} from './change-card';
import {CommitWarning} from './commit-flow';
import {DiffLayoutToggle} from './diff-layout';
import {
  browserMountEnv,
  DiffMounts,
  SPLIT_LIMITS,
  UNIFIED_LIMITS,
} from './diff-mounts';
import {DiffStat, FilePath} from './diff-stat';
import type {DiffNote, Draft} from './diff-viewer';
import type {FileChange} from './file-changes';
import {buildTree, treeOrder} from './file-tree';
import {findingNotes} from './finding-notes';
import {GitErrorCard} from './git-error';
import {GuideBody, ModeTabs, type ReviewMode} from './guide-view';
import {DiffViewer} from './lazy-viewers';
import {
  askOnLines,
  askToComment,
  commentGithubIssue,
  githubBlocked,
  lineLabel,
  type ReviewComment,
  unrecordedAsks,
} from './review';
import {
  getReviewSummary,
  type ReviewDraft,
  setReviewSummary,
} from './review-drafts';
import {useCommitFlow} from './use-commit-flow';
import {useDiffLayout} from './use-diff-layout';
import {
  fileStatus,
  type LoadedDiff,
  lineStats,
  totalStats,
} from './use-file-diffs';
import type {GitActions} from './use-git-state';
import type {ReviewApi} from './use-review';

// The toolbar includes the gap above the first card, so a stuck file header keeps the same gap and the code
// scrolling past it stays hidden. Its height can grow when controls wrap, so we publish its measured height in a
// CSS custom property for stuck file headers and anchor scroll margins.
const TOOLBAR_HEIGHT_VAR = '--changes-toolbar-h';
const BELOW_TOOLBAR = 'top-[var(--changes-toolbar-h,4rem)]';
const SCROLL_BELOW_TOOLBAR = 'scroll-mt-[var(--changes-toolbar-h,4rem)]';

// The toolbar's actions sit in the same recessed track as the segmented controls, with soft inner separators
// and rounded inner hover pills.
const ACTIONS =
  'flex h-[30px] shrink-0 items-center gap-0.5 rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px]';

const IN_GROUP =
  'h-full rounded-[calc(var(--radius-control)-2px)] border-0 bg-transparent px-2 text-[12px] text-ink hover:bg-floor-hover hover:text-ink aria-expanded:bg-selected aria-expanded:shadow-(--shadow-card-edge)';

// Shared by the commit and review popovers.
const POPOVER =
  'absolute top-full right-0 z-50 mt-1 w-[min(440px,calc(100vw-2rem))] overflow-hidden rounded-[16px] border border-hairline bg-surface-card shadow-(--shadow-md)';

const FIELD =
  'block w-full rounded-(--radius-input) border border-input-border bg-surface px-2.5 py-1.5 type-body text-ink outline-none placeholder:text-muted-soft focus:border-hairline-strong focus:shadow-[0_0_0_3px_var(--color-focus-ring)]';

export const ERROR_BANNER =
  'rounded-(--radius-control) border border-error-ink/25 bg-error-soft px-3 py-2 type-small whitespace-pre-wrap text-error-ink';

export type ChangesScopeMode = 'uncommitted' | 'branch';

export interface ChangesScopeProps {
  mode: ChangesScopeMode;
  onMode: (mode: ChangesScopeMode) => void;
  uncommittedCount: number;
  branchCount: number;
  /** Starts a review thread on a threadless checkout so comments, Guide, and Agent review unlock. */
  onStartThread?: () => void | Promise<void>;
  baseLabel?: string;
  basePicker?: ReactNode;
  pr?: BranchPr | null;
  /** The commit the branch was read at, which the page reviews; a GitHub review is posted against it. */
  headSha?: string | null;
  onPostPrReview?: (input: PostPrReviewInput) => Promise<PostPrReviewResult>;
}

export function ChangesPage({
  diffs,
  changes,
  review,
  mode,
  onMode,
  running,
  onSend,
  onSelect,
  git,
  onAskAgent,
  onCommitted,
  scope,
}: {
  git: GitActions;
  /** A commit made from the page went through, or the agent was asked to make it. */
  onCommitted?: () => void;
  /** The thread's saved review: comments, viewed files, guide and questions. */
  review: ReviewApi;
  mode: ReviewMode;
  onMode: (mode: ReviewMode) => void;
  /** Sends the agent a message, as if the user typed it. */
  onAskAgent: (message: {text: string; intent?: MessageIntent}) => void;
  diffs: Map<string, LoadedDiff>;
  changes: FileChange[];
  /** The agent is mid-turn, so it can't take the review yet. */
  running: boolean;
  onSend: (summary: string) => void | Promise<boolean>;
  onSelect: ReviewMenuProps['onSelect'];
  /** Optional Uncommitted vs Branch-vs-base scope switcher and PR review posting. */
  scope?: ChangesScopeProps;
}) {
  const {comments, viewed} = review;
  const [diffLayout, setDiffLayout] = useDiffLayout();
  const splitDiffs = diffLayout === 'split';
  // Switching layout rebuilds every built diff, so it starts a fresh set: only the cards near the view build at once.
  const [built, setBuilt] = useState(() => ({
    split: splitDiffs,
    mounts: newMounts(splitDiffs),
  }));

  if (built.split !== splitDiffs) {
    setBuilt({
      split: splitDiffs,
      mounts: newMounts(splitDiffs),
    });
  }

  const mounts = built.mounts;
  useEffect(() => () => mounts.stop(), [mounts]);
  const onToggleViewed = review.toggleViewed;
  const isBranchScope = scope?.mode === 'branch';
  const showScope = Boolean(
    scope && (scope.branchCount > 0 || scope.mode === 'branch'),
  );

  // In branch scope every changed file on the branch belongs to the guide/review (including committed work or PRs).
  // In uncommitted scope the guide covers the agent's edits; "View all" adds the checkout's other files, which have none.
  const own = useMemo(
    () => (isBranchScope ? changes : changes.filter(c => c.hunks.length > 0)),
    [changes, isBranchScope],
  );

  // Pre-index review comments, drafts, and comment numbers once per render instead of O(files * comments) inside fileCard().
  const commentNumbers = useMemo(
    () => new Map(comments.map((c, i) => [c.id, i + 1])),
    [comments],
  );

  const commentsByPath = useMemo(() => {
    const map = new Map<string, typeof comments>();

    for (const c of comments) {
      if (isBranchScope ? c.stage !== 'branch' : c.stage === 'branch') continue;
      let list = map.get(c.path);

      if (!list) {
        list = [];
        map.set(c.path, list);
      }

      list.push(c);
    }

    return map;
  }, [comments, isBranchScope]);

  const drafts = useMemo(
    () =>
      review.drafts.filter(d =>
        isBranchScope ? !d.stage || d.stage === 'branch' : !d.stage,
      ),
    [review.drafts, isBranchScope],
  );

  const draftsByPath = useMemo(() => {
    const map = new Map<string, typeof drafts>();

    for (const d of drafts) {
      let list = map.get(d.path);

      if (!list) {
        list = [];
        map.set(d.path, list);
      }

      list.push(d);
    }

    return map;
  }, [drafts]);

  // The guide is the user's call; opening its tab is what makes it, never a turn ending. So is an agent review.
  const openMode = (next: ReviewMode) => {
    onMode(next);
    if (
      next === 'guide' &&
      !review.guide &&
      own.length > 0 &&
      review.diffsLoaded
    )
      review.generateGuide();
  };

  const earlierAsks = unrecordedAsks(review.asks);

  const tree = useMemo(() => buildTree(changes), [changes]);
  const {additions, deletions} = totalStats(changes, diffs);
  // Files the user folded (true) or opened (false) by hand. Otherwise a file is open until it's marked viewed, so
  // a viewed file can be opened again without unmarking it, and "expand all" leaves viewed files closed. Files with
  // an in-progress draft stay open by default so returning to the review shows the draft right away.
  const [folds, setFolds] = useState<Map<string, boolean>>(() => new Map());
  const [startingThread, setStartingThread] = useState(false);
  const canReview = Boolean(review.threadId);

  const startThread = () => {
    if (!scope?.onStartThread || startingThread) return;
    setStartingThread(true);
    void Promise.resolve(scope.onStartThread()).finally(() =>
      setStartingThread(false),
    );
  };

  const isOpen = (path: string) =>
    folds.has(path)
      ? !folds.get(path)
      : !viewed.has(path) || draftsByPath.has(path);

  const viewedCount = changes.filter(c => viewed.has(c.path)).length;
  const allViewed = viewedCount === changes.length;
  const allCollapsed = changes.every(c => !isOpen(c.path));

  // The app renders this page again and again while an agent works, and there can be hundreds of cards. They're memoized,
  // so their handlers keep their identity.
  const toggleOpen = useStableCallback((path: string) =>
    setFolds(prev => new Map(prev).set(path, isOpen(path))),
  );

  // Marking a file viewed folds it and unmarking opens it, whatever was chosen by hand before.
  const toggleViewed = useStableCallback((path: string) => {
    setFolds(prev => {
      const next = new Map(prev);
      next.delete(path);

      return next;
    });

    onToggleViewed(path);
  });

  const startDraft = useStableCallback(review.startDraft);
  const changeDraft = useStableCallback(review.changeDraft);
  const cancelDraft = useStableCallback(review.cancelDraft);
  const addComment = useStableCallback(review.addComment);
  const updateComment = useStableCallback(review.updateComment);
  const removeComment = useStableCallback(review.removeComment);
  const decideFinding = useStableCallback(review.decideFinding);
  const askAbout = useStableCallback(
    (path: string, key: string, question: string) => {
      const target = drafts.find(d => d.key === key);
      if (!target) return;
      const {key: _k, text: _t, path: _p, ...where} = target;
      review.ask({question, path, ...where});
      review.cancelDraft(key);
    },
  );

  const pageRef = useRef<HTMLDivElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const page = pageRef.current;
    const toolbar = toolbarRef.current;
    if (!page || !toolbar) return;

    const sync = () => {
      // Floor so subpixel toolbar heights never leave a 1px seam above stuck file headers.
      const height = Math.floor(toolbar.getBoundingClientRect().height);
      if (height > 0) page.style.setProperty(TOOLBAR_HEIGHT_VAR, `${height}px`);
    };

    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(toolbar);

    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={pageRef}
      className="min-h-full min-w-0 overflow-x-clip text-[14px] text-ink"
    >
      <div
        ref={toolbarRef}
        className="sticky top-0 z-30 @container/toolbar flex min-h-16 min-w-0 flex-wrap items-center gap-x-2 gap-y-2 bg-surface px-4 pt-2 pb-4"
      >
        <ModeTabs mode={mode} onMode={openMode} />
        {showScope && scope && (
          <div className="flex min-w-0 shrink-0 items-center gap-1.5">
            <div
              role="tablist"
              aria-label="Diff scope"
              className="flex h-[30px] items-center rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={scope.mode === 'uncommitted'}
                disabled={
                  !canReview ||
                  (scope.uncommittedCount === 0 && scope.mode !== 'uncommitted')
                }
                title={
                  !canReview
                    ? 'Start a thread to review uncommitted changes'
                    : scope.uncommittedCount === 0
                      ? 'No uncommitted changes'
                      : undefined
                }
                onClick={() => scope.onMode('uncommitted')}
                className={cn(
                  'flex h-full items-center gap-1 rounded-[calc(var(--radius-control)-2px)] px-2 transition-colors',
                  scope.mode === 'uncommitted'
                    ? 'cursor-pointer bg-surface font-medium text-ink shadow-(--shadow-card-edge) dark:bg-surface-strong'
                    : !canReview || scope.uncommittedCount === 0
                      ? 'cursor-not-allowed text-muted-soft opacity-50'
                      : 'cursor-pointer text-muted-ink hover:bg-floor-hover hover:text-ink',
                )}
              >
                <span>Uncommitted</span>
                {scope.uncommittedCount > 0 && (
                  <span className="font-mono text-[11px] text-muted-soft tabular-nums">
                    {scope.uncommittedCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope.mode === 'branch'}
                disabled={scope.branchCount === 0 && scope.mode !== 'branch'}
                title={
                  scope.branchCount === 0
                    ? 'No committed branch changes'
                    : undefined
                }
                onClick={() => scope.onMode('branch')}
                className={cn(
                  'flex h-full items-center gap-1 rounded-[calc(var(--radius-control)-2px)] px-2 transition-colors',
                  scope.mode === 'branch'
                    ? 'cursor-pointer bg-surface font-medium text-ink shadow-(--shadow-card-edge) dark:bg-surface-strong'
                    : scope.branchCount === 0
                      ? 'cursor-not-allowed text-muted-soft opacity-50'
                      : 'cursor-pointer text-muted-ink hover:bg-floor-hover hover:text-ink',
                )}
              >
                {scope.pr ? (
                  <GitPullRequestIcon size={12} className="shrink-0" />
                ) : (
                  <GitBranchIcon size={12} className="shrink-0" />
                )}
                <span>{scope.pr ? `PR #${scope.pr.number}` : 'Branch'}</span>
                {scope.branchCount > 0 && (
                  <span className="font-mono text-[11px] text-muted-soft tabular-nums">
                    {scope.branchCount}
                  </span>
                )}
              </button>
            </div>
            {scope.mode === 'branch' &&
              (scope.basePicker ? (
                <div className="min-w-0 max-w-36 truncate">
                  {scope.basePicker}
                </div>
              ) : scope.baseLabel ? (
                <span className="hidden truncate font-mono text-[11px] text-muted-soft @6xl/toolbar:inline">
                  vs {scope.baseLabel}
                </span>
              ) : null)}
          </div>
        )}
        {/* Borderless summary: when the scope switcher is shown it already carries the file count. */}
        <span
          className={cn(
            'hidden h-[30px] shrink-0 items-center gap-2 px-1 text-[12px] whitespace-nowrap text-muted-ink',
            showScope ? '@4xl/toolbar:flex' : '@2xl/toolbar:flex',
          )}
        >
          {!showScope && (
            <span>
              {changes.length} {changes.length === 1 ? 'file' : 'files'}
            </span>
          )}
          <span className="hidden @4xl/toolbar:contents">
            <DiffStat
              additions={additions}
              deletions={deletions}
              squares={false}
            />
          </span>
        </span>
        <div
          className={cn(
            'flex w-full shrink-0 items-center justify-between gap-2',
            showScope
              ? '@2xl/toolbar:ml-auto @2xl/toolbar:w-auto @2xl/toolbar:justify-end'
              : '@lg/toolbar:ml-auto @lg/toolbar:w-auto @lg/toolbar:justify-end',
          )}
        >
          {!(mode === 'guide' && !canReview) && (
            <div className="flex shrink-0 items-center gap-2">
              {changes.length > 0 && canReview && (
                <>
                  <span
                    className="flex shrink-0 items-center gap-1.5 text-[12px] whitespace-nowrap text-muted-ink tabular-nums"
                    title={`${viewedCount} of ${changes.length} files viewed`}
                  >
                    <ViewedRing done={viewedCount} total={changes.length} />
                    {viewedCount}/{changes.length}
                    <span className="hidden @6xl/toolbar:inline">viewed</span>
                  </span>
                  <span
                    aria-hidden="true"
                    className="h-3.5 w-px shrink-0 bg-hairline-soft"
                  />
                </>
              )}
              <DiffLayoutToggle layout={diffLayout} onChange={setDiffLayout} />
              <Button
                variant="ghost"
                size="icon-sm"
                className="size-[30px] text-muted-ink"
                disabled={changes.length === 0 || (allCollapsed && allViewed)}
                title={allCollapsed ? 'Expand all files' : 'Collapse all files'}
                aria-label={
                  allCollapsed ? 'Expand all files' : 'Collapse all files'
                }
                onClick={() =>
                  setFolds(
                    allCollapsed
                      ? new Map()
                      : new Map(changes.map(c => [c.path, true])),
                  )
                }
              >
                {allCollapsed ? (
                  <ChevronsUpDownIcon size={14} />
                ) : (
                  <ChevronsDownUpIcon size={14} />
                )}
              </Button>
            </div>
          )}
          {!canReview ? (
            scope?.onStartThread && mode !== 'guide' ? (
              <Button
                variant="outline"
                size="sm"
                className="h-[30px] gap-1.5 px-2.5 text-[12px]"
                disabled={startingThread}
                onClick={startThread}
              >
                {startingThread ? (
                  <LoaderIcon size={13} className="animate-spin" />
                ) : (
                  <SparklesIcon size={13} />
                )}
                Start thread to review
              </Button>
            ) : null
          ) : (
            <div className={ACTIONS}>
              <AgentReview
                review={review}
                disabled={changes.length === 0 || !review.diffsLoaded}
                target={
                  isBranchScope
                    ? scope?.pr
                      ? `PR #${scope.pr.number}`
                      : 'branch'
                    : undefined
                }
                className={IN_GROUP}
              />
              {(!isBranchScope || (scope?.uncommittedCount ?? 0) > 0) && (
                <>
                  <GroupSeparator />
                  <CommitMenu
                    key={review.threadId}
                    git={git}
                    running={running}
                    onAskAgent={onAskAgent}
                    onCommitted={onCommitted}
                  />
                </>
              )}
              <GroupSeparator />
              <ReviewMenu
                key={`${review.threadId}:${Boolean(scope?.pr)}`}
                review={review}
                onSelect={onSelect}
                grouped
                running={running}
                onSend={onSend}
                pr={scope?.pr}
                reviewedHead={scope?.headSha}
                branchView={isBranchScope}
                defaultDestination={
                  isBranchScope && scope?.pr ? 'github' : 'agent'
                }
                onPostPrReview={scope?.onPostPrReview}
              />
            </div>
          )}
        </div>
      </div>
      {git.error && (
        <GitErrorCard
          error={git.error}
          running={running}
          onDismiss={git.clearError}
          onAskAgent={text => onAskAgent({text})}
          className="mx-4 mb-4"
        />
      )}

      <div className="flex px-4 pb-4">
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          {changes.length === 0 && (
            <div className="flex flex-col items-center gap-2 rounded-(--radius-card) border border-dashed border-hairline py-16 text-center text-muted-ink">
              <FileDiffIcon size={24} strokeWidth={1.5} />
              <span className="text-[14px] font-medium text-ink">
                No changes to review
              </span>
              <span className="text-[12px]">
                {isBranchScope
                  ? `No files differ from ${scope?.baseLabel ?? 'the base branch'}.`
                  : 'Files the agent edits in this thread show up here.'}
              </span>
            </div>
          )}
          {mode === 'guide' && !canReview ? (
            <div className="flex flex-col items-center gap-3 rounded-(--radius-card) border border-dashed border-hairline py-16 text-center text-muted-ink">
              <SparklesIcon size={24} strokeWidth={1.5} />
              <div className="flex flex-col gap-1">
                <span className="text-[14px] font-medium text-ink">
                  Start a thread to generate a guide
                </span>
                <span className="text-[12px]">
                  Review guides, inline comments, and agent review belong to a
                  thread in this checkout.
                </span>
              </div>
              {scope?.onStartThread && (
                <Button
                  variant="outline"
                  size="sm"
                  className="mt-1 gap-1.5"
                  disabled={startingThread}
                  onClick={startThread}
                >
                  {startingThread ? (
                    <LoaderIcon size={13} className="animate-spin" />
                  ) : (
                    <SparklesIcon size={13} />
                  )}
                  Start thread to review
                </Button>
              )}
            </div>
          ) : mode === 'guide' && own.length > 0 ? (
            <GuideBody
              review={review}
              paths={own.map(c => c.path)}
              renderFile={path => {
                const change = own.find(c => c.path === path);

                return change ? fileCard(change, true) : null;
              }}
            />
          ) : (
            treeOrder(tree).map(change => fileCard(change, false))
          )}
          {mode === 'guide' && earlierAsks.length > 0 && (
            <section className="flex flex-col gap-3">
              <h2 className="type-caption font-medium text-muted-soft">
                Earlier questions
              </h2>
              <p className="max-w-[72ch] text-[12px] text-muted-ink">
                Asked before questions kept which changes they were on, so they
                aren't shown on lines. A comment made from one stays off the PR.
              </p>
              {earlierAsks.map(a => (
                <div key={a.id} className="flex flex-col gap-1.5 px-1">
                  <FilePath path={a.path ?? ''} />
                  {askCard(a)}
                </div>
              ))}
            </section>
          )}
          {changes.length > 0 && canReview && allViewed && (
            <AllReviewed
              files={changes.length}
              comments={comments.length + review.quotes.length}
              running={running}
              onSend={onSend}
            />
          )}
        </div>
      </div>
    </div>
  );

  /**
   * A file's card, with the agent review's findings under the lines they're about. In the guide, the draft on its
   * lines can also ask about them, and questions show under them.
   */
  function fileCard(change: FileChange, asking: boolean) {
    const path = change.path;
    const own = commentsByPath.get(path) ?? EMPTY_COMMENTS;
    const asks = asking
      ? review.asks.filter(a => askOnLines(a, path, isBranchScope))
      : [];

    return (
      <FileCard
        key={path}
        diff={diffs.get(path)}
        change={change}
        sideBySide={splitDiffs}
        mounts={mounts}
        viewed={viewed.has(path)}
        open={isOpen(path)}
        onToggleOpen={toggleOpen}
        onToggleViewed={canReview && diffs.has(path) ? toggleViewed : undefined}
        comments={own}
        commentNumbers={commentNumbers}
        reviewing={comments.length > 0}
        drafts={draftsByPath.get(path) ?? EMPTY_DRAFTS}
        onStartDraft={canReview ? startDraft : undefined}
        onChangeDraft={changeDraft}
        onCancelDraft={cancelDraft}
        onAddComment={addComment}
        onAsk={asking ? askAbout : undefined}
        findings={review.findings}
        onDecideFinding={decideFinding}
        asks={
          asks.length > 0
            ? asks.map(a => ({
                key: a.id,
                side: a.side ?? 'new',
                line:
                  (a.side === 'old' ? a.endLine : a.anchor) ?? a.endLine ?? 1,
                node: askCard(a),
              }))
            : undefined
        }
        commentEdits={review.commentEdits}
        editing={own
          .filter(c => review.commentEdits.get(c.id) !== undefined)
          .map(c => c.id)
          .join()}
        onEditComment={updateComment}
        onDeleteComment={removeComment}
      />
    );
  }

  /** A question on lines and its answers; made a comment, it stays in the view it was asked in. */
  function askCard(a: ReviewAsk) {
    return (
      <AskCard
        ask={a}
        answering={review.asking.has(a.id)}
        onDismiss={() => review.dismissAsk(a.id)}
        onReply={text => review.reply(a.id, text)}
        onMakeComment={() => {
          review.dismissAsk(a.id);
          review.makeComment(askToComment(a, a.path ?? ''));
        }}
      />
    );
  }
}

/** The scheduler for one diff layout: side-by-side diffs keep fewer editors. */
function newMounts(split: boolean): DiffMounts {
  return new DiffMounts(
    browserMountEnv(scrollParent),
    split ? SPLIT_LIMITS : UNIFIED_LIMITS,
  );
}

/** How far outside the scroll container a file's diff builds at once if it wasn't built ahead. */
const MOUNT_MARGIN = '1200px 0px';

/**
 * Whether the element is near the scroll container's visible area while `active`. A near card builds its Monaco
 * diff at once; others build ahead or drop on DiffMounts' schedule, keeping their measured height so scrolling
 * never jumps.
 *
 * Passes the nearest scrolling ancestor as `root` so `rootMargin` actually applies (with `root: null`, an inner
 * `overflow-y: auto` container clips targets to its exact box with 0px margin).
 */
interface SharedNearObserver {
  observer: IntersectionObserver;
  callbacks: Map<Element, (intersecting: boolean) => void>;
}

const sharedNearObservers = new WeakMap<Element, SharedNearObserver>();
let viewportNearObserver: SharedNearObserver | undefined;

function getSharedNearObserver(
  scroller: Element,
  root: Element | null,
): SharedNearObserver {
  const existing = root ? sharedNearObservers.get(root) : viewportNearObserver;
  if (existing) return existing;

  const callbacks = new Map<Element, (intersecting: boolean) => void>();
  const observer = new IntersectionObserver(
    entries => {
      // Ignore callbacks while the scroll container is hidden (e.g. an inactive tab with display:none).
      if (scroller.clientHeight === 0) return;

      for (const entry of entries) {
        callbacks.get(entry.target)?.(entry.isIntersecting);
      }
    },
    {root, rootMargin: MOUNT_MARGIN},
  );

  const created: SharedNearObserver = {observer, callbacks};
  if (root) sharedNearObservers.set(root, created);
  else viewportNearObserver = created;

  return created;
}

function useNearView(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
): boolean {
  const [near, setNear] = useState(false);
  const [prevActive, setPrevActive] = useState(active);

  if (prevActive !== active) {
    setPrevActive(active);
    if (!active && near) setNear(false);
  }

  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    const scroller = scrollParent(el);
    const root =
      scroller === document.documentElement ||
      scroller === document.scrollingElement
        ? null
        : scroller;

    const shared = getSharedNearObserver(scroller, root);
    shared.callbacks.set(el, setNear);
    shared.observer.observe(el);

    return () => {
      shared.observer.unobserve(el);
      shared.callbacks.delete(el);

      if (shared.callbacks.size === 0) {
        shared.observer.disconnect();

        if (root) {
          if (sharedNearObservers.get(root) === shared) {
            sharedNearObservers.delete(root);
          }
        } else if (viewportNearObserver === shared) {
          viewportNearObserver = undefined;
        }
      }
    };
  }, [ref, active]);

  return active && near;
}

/** A number that goes up whenever the diff's text changes. */
function useContentVersion(diff: LoadedDiff | undefined): number {
  const text = diff && !('error' in diff) ? diff : undefined;
  const original = text?.original;
  const modified = text?.modified;
  const [seen, setSeen] = useState({original, modified, version: 0});

  if (seen.original !== original || seen.modified !== modified) {
    const next = {original, modified, version: seen.version + 1};
    setSeen(next);

    return next.version;
  }

  return seen.version;
}

/**
 * Whether the card's diff is built, while it's `active` (open with a text diff): when it's near the view or holds a
 * draft (`pinned`), or when `mounts` built it ahead or kept it for this `content` version. A kept editor whose
 * text changed shows the placeholder until `mounts` rebuilds it, instead of every kept editor rebuilding at once.
 */
function useDiffMount(
  mounts: DiffMounts,
  ref: RefObject<HTMLElement | null>,
  {
    active,
    content,
    height,
    near,
    pinned,
  }: {
    active: boolean;
    content: number;
    height?: number;
    near: boolean;
    pinned: boolean;
  },
): {built: boolean; settled: () => void} {
  const id = useId();
  const cost = height ?? 0;
  const subscribe = useCallback(
    (listener: () => void) => mounts.subscribe(id, listener),
    [mounts, id],
  );

  const settled = useCallback(() => mounts.settled(id), [mounts, id]);
  const kept = useSyncExternalStore(subscribe, () =>
    mounts.isBuilt(id, content),
  );

  useEffect(() => {
    if (!active) return;

    return () => mounts.remove(id);
  }, [mounts, id, active]);

  useEffect(() => {
    if (active && ref.current)
      mounts.set(id, {el: ref.current, cost, near, pinned, content});
  }, [mounts, id, ref, active, cost, near, pinned, content]);

  return {built: near || pinned || kept, settled};
}

/** Roughly the height a diff will take, from its changed lines and the context shown around them. */
function placeholderHeight(change: FileChange, diff: LoadedDiff): number {
  const {additions, deletions} = lineStats(change, diff);

  return Math.min(additions + deletions + 7, 400) * 19;
}

/** A file's diff under its header. Memoized: what it shows comes in as props, or from a store it subscribes to. */
const FileCard = memo(function FileCard({
  diff,
  change,
  sideBySide,
  viewed,
  open,
  onToggleOpen,
  onToggleViewed,
  comments,
  commentNumbers,
  reviewing,
  drafts,
  onStartDraft,
  onChangeDraft,
  onCancelDraft,
  onAddComment,
  onAsk,
  findings,
  onDecideFinding,
  asks,
  commentEdits,
  editing,
  onEditComment,
  onDeleteComment,
  mounts,
}: {
  mounts: DiffMounts;
  onAsk?: (path: string, key: string, text: string) => void;
  findings: ReviewApi['findings'];
  onDecideFinding: ReviewApi['decideFinding'];
  /** Questions on its lines, and their answers. */
  asks?: DiffNote[];
  /** Undefined while it loads. */
  diff: LoadedDiff | undefined;
  change: FileChange;
  sideBySide: boolean;
  viewed: boolean;
  open: boolean;
  onToggleOpen: (path: string) => void;
  /** Absent on a threadless checkout where viewed state can't be saved yet, and until there's a diff to have seen. */
  onToggleViewed?: (path: string) => void;
  comments: ReviewComment[];
  commentNumbers?: Map<string, number>;
  reviewing: boolean;
  drafts: ReviewDraft[];
  /** Without it the diff is view-only: no "+" to comment. */
  onStartDraft?: (path: string, draft: Draft) => void;
  onChangeDraft: (key: string, text: string) => void;
  onCancelDraft: (key: string) => void;
  onAddComment: (key: string, text: string) => void;
  commentEdits: ReviewApi['commentEdits'];
  /** Which of its comments are open for editing: `commentEdits` stays the same object as they open and close. */
  editing: string;
  onEditComment: ReviewApi['updateComment'];
  onDeleteComment: (id: string) => void;
}) {
  const section = useRef<HTMLElement>(null);
  const header = useRef<HTMLElement>(null);

  // Folding a file while its header is stuck pulls the files below up past the top of the view, so the page
  // scrolls back to keep the folded header where it was.
  const keepInView = (fold: () => void) => {
    const stuck =
      open &&
      section.current &&
      header.current &&
      section.current.getBoundingClientRect().top <
        header.current.getBoundingClientRect().top - 1;

    fold();
    if (stuck)
      requestAnimationFrame(() =>
        section.current?.scrollIntoView({block: 'start'}),
      );
  };

  const near = useNearView(section, open);
  const [measuredHeight, setMeasuredHeight] = useState<number | null>(null);
  const hasTextDiff = Boolean(diff && !('error' in diff) && !diff.binary);
  const expectedHeight =
    measuredHeight ??
    (hasTextDiff && diff ? placeholderHeight(change, diff) : undefined);

  // Monaco is built when the card is near the viewport (or has an unsaved draft or comment edit), or ahead of time while the
  // page is idle, and stays until DiffMounts drops it to keep memory in budget; read-only comments and review
  // findings re-render from props when it's built again.
  const canBuild = open && hasTextDiff;
  const content = useContentVersion(diff);
  const {built, settled} = useDiffMount(mounts, section, {
    active: canBuild,
    content,
    height: expectedHeight,
    near,
    // A draft or a comment being edited holds unsaved text: keep its editor.
    pinned: drafts.length > 0 || editing !== '',
  });

  const showDiff = canBuild && built;

  const status = fileStatus(diff);
  const isNew = status === 'new';
  const isDeleted = status === 'deleted';

  return (
    <section
      ref={section}
      id={anchor(change.path)}
      className={cn(
        SCROLL_BELOW_TOOLBAR,
        'rounded-(--radius-card) border border-hairline bg-code-bg',
      )}
    >
      {/* The backing covers the card's own top edge in the page colour, and the header draws its rounded border on
          it, so the header looks the same at rest and stuck, with code scrolling under its corners. */}
      <header
        ref={header}
        className={cn(
          'sticky z-20 -mx-px -mt-px bg-surface',
          BELOW_TOOLBAR,
          !open && '-mb-px',
        )}
      >
        <div
          className={cn(
            'group/header flex h-11 items-center gap-2 rounded-t-(--radius-card) border border-hairline bg-surface px-2',
            !open && 'rounded-b-(--radius-card)',
          )}
        >
          <button
            type="button"
            className="shrink-0 cursor-pointer rounded p-1 text-muted-ink hover:bg-floor-hover hover:text-ink"
            onClick={() => keepInView(() => onToggleOpen(change.path))}
            title={open ? 'Collapse file' : 'Expand file'}
            aria-expanded={open}
          >
            {open ? (
              <ChevronDownIcon size={16} />
            ) : (
              <ChevronRightIcon size={16} />
            )}
          </button>
          <span
            className={cn(
              'flex min-w-0 transition-opacity',
              viewed && 'opacity-60',
            )}
          >
            {isDeleted ? (
              <FilePath path={change.path} />
            ) : (
              <OpenablePath path={change.path} />
            )}
          </span>
          <CopyButton
            text={change.path}
            label="Copy file path"
            className="group-hover/header:opacity-100"
          />
          {!isDeleted && <OpenFileButton path={change.path} />}
          {(isNew || isDeleted) && (
            <span
              className={cn(
                'shrink-0 rounded-(--radius-pill) px-2 py-0.5 type-badge',
                isNew
                  ? 'bg-diff-insert-line text-diff-insert-ink'
                  : 'bg-diff-delete-line text-diff-delete-ink',
              )}
            >
              {isNew ? 'New' : 'Deleted'}
            </span>
          )}
          <span
            className={cn(
              'ml-auto shrink-0 pl-2 transition-opacity',
              viewed && 'opacity-50',
            )}
          >
            <DiffStat {...lineStats(change, diff)} />
          </span>
          {onToggleViewed && (
            <ViewedToggle
              viewed={viewed}
              onToggle={() =>
                viewed
                  ? onToggleViewed(change.path)
                  : keepInView(() => onToggleViewed(change.path))
              }
            />
          )}
        </div>
      </header>
      {open && (
        // clip, not hidden: a hidden box can still be scrolled by focus, and Monaco's find scrolled it to keep its
        // widget in view, shifting the code inside the card where the page couldn't follow.
        <div className="overflow-clip rounded-b-(--radius-card)">
          {diff === undefined ? (
            <p className="px-4 py-6 text-center type-small text-muted-ink">
              Loading diff…
            </p>
          ) : 'error' in diff ? (
            <p className="px-4 py-6 text-center type-small text-error-ink">
              {diff.error}
            </p>
          ) : diff.binary ? (
            <p className="px-4 py-6 text-center type-small text-muted-ink">
              Binary file changed; there's no text diff to show.
            </p>
          ) : !showDiff ? (
            // Off screen, a placeholder stands in at the card's last measured (or estimated) height so Monaco editors
            // unmount cleanly without shifting scroll position.
            <div style={{height: expectedHeight}} />
          ) : (
            <DiffViewer
              path={change.path}
              original={diff.original}
              modified={diff.modified}
              sideBySide={sideBySide}
              offscreen={!near}
              initialHeight={expectedHeight}
              onHeightChange={h => {
                setMeasuredHeight(prev => (prev === h ? prev : h));
                settled();
              }}
              comments={comments}
              commentNumbers={commentNumbers}
              drafts={drafts}
              reviewing={reviewing}
              onStartDraft={onStartDraft && (d => onStartDraft(change.path, d))}
              onChangeDraft={onChangeDraft}
              onCancelDraft={onCancelDraft}
              onAddComment={onAddComment}
              onAsk={onAsk && ((key, text) => onAsk(change.path, key, text))}
              notes={[
                ...findingNotes(findings, change.path, onDecideFinding),
                ...(asks ?? []),
              ]}
              commentEdits={commentEdits}
              onEditComment={onEditComment}
              onDeleteComment={onDeleteComment}
            />
          )}
        </div>
      )}
    </section>
  );
});

/** Under the last file once every one is viewed: a calm finish line, with the next step. */
function AllReviewed({
  files,
  comments,
  running,
  onSend,
}: {
  files: number;
  comments: number;
  running: boolean;
  onSend: (summary: string) => void | Promise<boolean>;
}) {
  return (
    <div className="flex items-center gap-3 rounded-(--radius-card) border border-hairline bg-surface px-4 py-3">
      <CircleCheckIcon size={18} className="shrink-0 text-success-ink" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="font-medium text-ink">
          All {files} {files === 1 ? 'file' : 'files'} reviewed
        </span>
        <span className="text-[12px] text-muted-ink">
          {comments > 0
            ? running
              ? 'Send your comments to the agent once it finishes.'
              : `Send your ${comments === 1 ? 'comment' : `${comments} comments`} to the agent, or keep adding more.`
            : "Nice work. Commit when you're ready."}
        </span>
      </div>
      {comments > 0 && (
        <Button size="sm" disabled={running} onClick={() => onSend('')}>
          Send to agent
        </Button>
      )}
    </div>
  );
}

/** The hairline between two actions in the toolbar's group. */
function GroupSeparator() {
  return (
    <span aria-hidden className="mx-0.5 h-3.5 w-px shrink-0 bg-hairline-soft" />
  );
}

/** How many files are marked viewed, as a ring that fills green like their Viewed ticks. */
function ViewedRing({done, total}: {done: number; total: number}) {
  const size = 16;
  const r = (size - 3) / 2;
  const length = 2 * Math.PI * r;

  return (
    <svg width={size} height={size} className="shrink-0 -rotate-90" aria-hidden>
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={2}
        className="stroke-hairline-strong"
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        strokeWidth={2}
        strokeLinecap="round"
        strokeDasharray={length}
        strokeDashoffset={total ? length * (1 - done / total) : length}
        className={cn(
          'stroke-success-ink transition-[stroke-dashoffset] duration-300',
          done === 0 && 'opacity-0',
        )}
      />
    </svg>
  );
}

/** A file header's "Viewed" mark: a circle that ticks green. */
export function ViewedToggle({
  viewed,
  onToggle,
}: {
  viewed: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className={cn(
        'inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-(--radius-control) px-2 text-[12px] select-none hover:bg-floor-hover hover:text-ink has-focus-visible:shadow-[0_0_0_3px_var(--color-focus-ring)]',
        viewed ? 'text-ink' : 'text-muted-ink',
      )}
    >
      <input
        type="checkbox"
        className="sr-only"
        checked={viewed}
        onChange={onToggle}
      />
      {viewed ? (
        <CircleCheckIcon size={15} className="text-success-ink" />
      ) : (
        <CircleIcon size={15} className="text-muted-soft" />
      )}
      Viewed
    </label>
  );
}

/** Copies text, showing a tick for a moment after. Shown while the pointer is over the file header (group/header). */
/** Opens the whole file, as it is now, in its own tab next to the chat. */
function OpenFileButton({path}: {path: string}) {
  const {openFile, canSplit} = useArtifacts();
  if (!openFile) return null;

  return (
    <WithSplitMenu
      openLabel="View whole file"
      onOpen={() => openFile(path)}
      onSplit={canSplit ? edge => openFile(path, edge) : undefined}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label="View whole file"
              className="shrink-0 cursor-pointer rounded p-1 text-muted-ink opacity-0 transition-opacity group-hover/header:opacity-100 hover:bg-floor-hover hover:text-ink focus-visible:opacity-100"
              onClick={() => openFile(path)}
            />
          }
        >
          <FileTextIcon size={14} />
        </TooltipTrigger>
        <TooltipContent>View whole file</TooltipContent>
      </Tooltip>
    </WithSplitMenu>
  );
}

/**
 * Commits the changed files from the review page, like the changes bar above the composer, and pushes. One button:
 * "Commit" while there are changes, with pushing offered in its menu, and "Push" once there's only pushing left.
 */
function CommitMenu({
  git,
  running,
  onAskAgent,
  onCommitted,
}: {
  git: GitActions;
  running: boolean;
  onAskAgent: (message: {text: string; intent: MessageIntent}) => void;
  onCommitted?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState('');
  const flow = useCommitFlow(git, onAskAgent, () => {
    setMessage('');
    setOpen(false);
    onCommitted?.();
  });

  const {state, busy} = git;
  const hasChanges = state !== null && state.uncommitted > 0;
  const canCommit = hasChanges && !running;
  const canPush = state !== null && state.unpushed > 0 && state.canPush;
  const files = state
    ? `${state.uncommitted} ${state.uncommitted === 1 ? 'file' : 'files'}`
    : '';

  const commits = state
    ? `${state.unpushed} ${state.unpushed === 1 ? 'commit' : 'commits'}`
    : '';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (message.trim()) await flow.commit(message.trim());
  };

  return (
    <>
      {!hasChanges && canPush ? (
        <Button
          variant="ghost"
          size="sm"
          className={IN_GROUP}
          disabled={busy !== null}
          title={`Push ${commits}`}
          onClick={() => void git.push()}
        >
          {busy === 'push' ? (
            <LoaderIcon size={14} className="animate-spin" />
          ) : (
            <ArrowUpIcon size={14} />
          )}
          Push
        </Button>
      ) : (
        <div className="relative h-full">
          <Button
            variant="ghost"
            size="sm"
            className={IN_GROUP}
            disabled={(!canCommit && !canPush) || busy !== null}
            title={
              running && !canPush ? 'The agent is still working' : 'Commit'
            }
            aria-label="Commit"
            aria-expanded={open}
            onClick={() => setOpen(o => !o)}
          >
            {busy === 'push' ? (
              <LoaderIcon size={14} className="animate-spin" />
            ) : (
              <GitCommitHorizontalIcon size={14} />
            )}
            <span className="hidden @4xl/toolbar:inline">Commit</span>
            <ChevronDownIcon size={14} />
          </Button>
          {open && (canCommit || canPush) && (
            <>
              <button
                type="button"
                aria-label="Close"
                className="fixed inset-0 z-40 cursor-default"
                onClick={() => {
                  setOpen(false);
                  flow.cancel();
                }}
              />
              {flow.warning ? (
                <div className={cn(POPOVER, 'text-[12px]')}>
                  <CommitWarning flow={flow} busy={busy !== null} />
                </div>
              ) : (
                <form onSubmit={submit} className={POPOVER}>
                  <div className="border-b border-hairline px-3 py-2 type-body-strong text-ink">
                    Commit {files}
                  </div>
                  <div className="p-3">
                    {!canCommit && (
                      <p className="mb-2 type-caption text-muted-ink">
                        The agent is still working. Commit when it finishes.
                      </p>
                    )}
                    <input
                      ref={el => el?.focus()}
                      disabled={!canCommit}
                      value={message}
                      onChange={e => setMessage(e.target.value)}
                      onKeyDown={e => e.key === 'Escape' && setOpen(false)}
                      placeholder="Commit message"
                      aria-label="Commit message"
                      className={FIELD}
                    />
                    {canPush && (
                      <div className="mt-3 flex items-center gap-2 type-caption text-muted-ink">
                        <span className="mr-auto">
                          {commits} not pushed yet
                        </span>
                        <Button
                          variant="ghost"
                          size="xs"
                          disabled={busy !== null}
                          onClick={() =>
                            void git.push().then(() => setOpen(false))
                          }
                        >
                          <ArrowUpIcon size={12} />
                          Push now
                        </Button>
                      </div>
                    )}
                  </div>
                  <div className="flex justify-end gap-2 border-t border-hairline px-3 py-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="mr-auto"
                      disabled={!canCommit || busy !== null}
                      title="Stage the changes and ask the agent to commit them, writing the message itself"
                      onClick={() => void flow.agentCommit()}
                    >
                      {busy === 'agent' ? (
                        <LoaderIcon size={14} className="animate-spin" />
                      ) : (
                        <SparklesIcon size={14} />
                      )}
                      Agent commit
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setOpen(false)}
                    >
                      Cancel
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={!canCommit || !message.trim() || busy !== null}
                    >
                      {busy === 'commit' && (
                        <LoaderIcon size={14} className="animate-spin" />
                      )}
                      Commit {files}
                    </Button>
                  </div>
                </form>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

export interface ReviewMenuProps {
  review: ReviewApi;
  running: boolean;
  onSend: (summary: string) => void | Promise<boolean>;
  onSelect: (comment: ReviewComment) => void;
  grouped?: boolean;
  pr?: BranchPr | null;
  /** The commit the reviewed diff was read at; posting to GitHub needs it. */
  reviewedHead?: string | null;
  /** Whether the page shows the branch's commits, the only changes a PR has; uncommitted ones can't go to GitHub. */
  branchView?: boolean;
  defaultDestination?: 'agent' | 'github';
  onPostPrReview?: (input: PostPrReviewInput) => Promise<PostPrReviewResult>;
}

const isDestination = (v: unknown): v is 'agent' | 'github' =>
  v === 'agent' || v === 'github';

const PR_EVENTS: {value: PrReviewEvent; label: string}[] = [
  {value: 'COMMENT', label: 'Comment'},
  {value: 'APPROVE', label: 'Approve'},
  {value: 'REQUEST_CHANGES', label: 'Request changes'},
];

export function ReviewMenu({
  review,
  running,
  onSend,
  onSelect,
  grouped,
  pr,
  reviewedHead,
  branchView = false,
  defaultDestination = 'agent',
  onPostPrReview,
}: ReviewMenuProps): ReactNode {
  const {threadId, comments, quotes} = review;
  const count = comments.length + quotes.length;
  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState('');
  const canPostPr = Boolean(
    pr && pr.state !== 'merged' && pr.state !== 'closed' && onPostPrReview,
  );

  const [savedDest, setSavedDest] = useStoredState<'agent' | 'github'>(
    'n8n-werk:review-destination',
    defaultDestination,
    isDestination,
  );

  const dest: 'agent' | 'github' = canPostPr ? savedDest : 'agent';
  // A pick holds for the PR head it was made on: another head, or the next review after posting, starts back at
  // Comment, so an approval never carries over to code the user didn't pick it for.
  const pickedFor = pr && reviewedHead ? `${pr.number}@${reviewedHead}` : null;
  const [picked, setPicked] = useState<{
    event: PrReviewEvent;
    for: string | null;
  }>({event: 'COMMENT', for: null});

  const event = picked.for === pickedFor ? picked.event : 'COMMENT';
  const setEvent = (next: PrReviewEvent) =>
    setPicked({event: next, for: pickedFor});

  const [posting, setPosting] = useState(false);
  const [postErr, setPostErr] = useState<{
    message: string;
    for: string | null;
  } | null>(null);

  const postError =
    postErr && postErr.for === pickedFor ? postErr.message : null;

  const setPostError = (message: string | null) =>
    setPostErr(message ? {message, for: pickedFor} : null);

  const updateSummary = (text: string) => {
    setSummary(text);
    setReviewSummary(threadId, text);
  };

  const fileCount = new Set(comments.map(c => c.path)).size;
  const canSendAgent =
    !posting && !running && (count > 0 || summary.trim() !== '');

  const blocked = pr
    ? githubBlocked(pr.number, branchView, reviewedHead, comments)
    : null;

  const canPostGithub =
    canPostPr &&
    !blocked &&
    !posting &&
    (event === 'APPROVE' || comments.length > 0 || summary.trim() !== '');

  const canSubmit = dest === 'github' ? canPostGithub : canSendAgent;

  const submit = () => {
    if (dest === 'github') {
      if (!canPostGithub || !pr || !reviewedHead || !onPostPrReview) return;
      setPosting(true);
      setPostError(null);
      const posted = comments.map(c => c.id);
      void onPostPrReview({
        prNumber: pr.number,
        headSha: reviewedHead,
        event,
        body: summary.trim(),
        comments: comments.map(c => ({
          path: c.path,
          side: c.side === 'old' ? 'LEFT' : 'RIGHT',
          line: c.endLine,
          ...(c.startLine < c.endLine ? {startLine: c.startLine} : {}),
          body: c.text,
        })),
      })
        .then(res => {
          // Only the comments that went out: others written while it posted stay.
          review.removeComments(posted);
          updateSummary('');
          setEvent('COMMENT');
          setOpen(false);
          notify(
            res.url
              ? `Posted review to PR #${pr.number}`
              : `Submitted review on PR #${pr.number}`,
          );
        })
        .catch(err => setPostError(ipcErrorMessage(err)))
        .finally(() => setPosting(false));

      return;
    }

    if (!canSendAgent) return;
    const result = onSend(summary);

    const finish = () => {
      updateSummary('');
      setOpen(false);
    };

    if (result) {
      setPosting(true);
      void result
        .then(sent => {
          if (sent) finish();
        })
        .finally(() => setPosting(false));
    } else finish();
  };

  return (
    <div className={cn('relative', grouped && 'h-full')}>
      {/* Filled only once there are comments to send; until then it weighs the same as the other actions. */}
      <Button
        variant={count > 0 ? 'default' : 'ghost'}
        size="sm"
        className={cn(
          grouped &&
            'h-full rounded-[calc(var(--radius-control)-2px)] border-0 px-2 text-[12px]',
          grouped && count === 0 && IN_GROUP,
        )}
        aria-expanded={open}
        onClick={() => {
          setSummary(getReviewSummary(threadId));
          if (!open) setPostError(null);
          setOpen(!open);
        }}
      >
        <span className="@4xl/toolbar:hidden">Review</span>
        <span className="hidden @4xl/toolbar:inline">Review changes</span>
        {count > 0 && (
          <span className="rounded-full bg-primary-foreground/20 px-1.5 text-[11px]">
            {count}
          </span>
        )}
        <ChevronDownIcon size={14} />
      </Button>
      {open && (
        <>
          <button
            type="button"
            aria-label="Close"
            className="fixed inset-0 z-40 cursor-default"
            onClick={() => setOpen(false)}
          />
          <div className={POPOVER}>
            <div className="flex items-center justify-between px-3 pt-3 pb-2.5">
              <span className="flex items-center gap-1.5 type-small font-medium text-ink">
                Review changes
                {count > 0 && (
                  <span className="type-caption font-normal text-muted-ink">
                    · {count}
                  </span>
                )}
              </span>
              {fileCount > 0 && (
                <span className="type-caption text-muted-soft">
                  {fileCount} {fileCount === 1 ? 'file' : 'files'}
                </span>
              )}
            </div>
            {canPostPr && pr && (
              <div className="space-y-1.5 border-b border-hairline px-3 pb-3">
                <div
                  role="tablist"
                  aria-label="Review destination"
                  className="grid grid-cols-2 rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px]"
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={dest === 'github'}
                    onClick={() => {
                      setSavedDest('github');
                      setPostError(null);
                    }}
                    className={cn(
                      'flex cursor-pointer items-center justify-center gap-1.5 rounded-[calc(var(--radius-control)-2px)] px-2 py-1 transition-colors',
                      dest === 'github'
                        ? 'bg-surface font-medium text-ink shadow-xs'
                        : 'text-muted-ink hover:text-ink',
                    )}
                  >
                    <GitPullRequestIcon size={12} />
                    <span>GitHub PR #{pr.number}</span>
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={dest === 'agent'}
                    onClick={() => {
                      setSavedDest('agent');
                      setPostError(null);
                    }}
                    className={cn(
                      'flex cursor-pointer items-center justify-center gap-1.5 rounded-[calc(var(--radius-control)-2px)] px-2 py-1 transition-colors',
                      dest === 'agent'
                        ? 'bg-surface font-medium text-ink shadow-xs'
                        : 'text-muted-ink hover:text-ink',
                    )}
                  >
                    <SparklesIcon size={12} />
                    <span>Local agent</span>
                  </button>
                </div>
                {dest === 'github' && (
                  <div
                    role="radiogroup"
                    aria-label="Review verdict"
                    className="grid grid-cols-3 rounded-(--radius-control) border border-hairline bg-floor p-0.5 text-[12px]"
                  >
                    {PR_EVENTS.map(opt => (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={event === opt.value}
                        onClick={() => setEvent(opt.value)}
                        className={cn(
                          'flex cursor-pointer items-center justify-center gap-1 rounded-[calc(var(--radius-control)-2px)] px-2 py-1 transition-colors',
                          event === opt.value
                            ? 'bg-surface font-medium text-ink shadow-xs'
                            : 'text-muted-ink hover:text-ink',
                        )}
                      >
                        {event === opt.value && <CheckIcon size={11} />}
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
            <div className="space-y-2.5 p-3">
              {comments.length > 0 && (
                <ul className="max-h-60 divide-y divide-hairline-soft overflow-y-auto overscroll-contain rounded-(--radius-control) border border-hairline-soft bg-surface">
                  {comments.map((c, i) => {
                    const name = c.path.split('/').pop() ?? c.path;

                    return (
                      <li
                        key={c.id}
                        className="group flex items-start transition-colors hover:bg-floor-hover"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setOpen(false);
                            onSelect(c);
                          }}
                          className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5 px-3 py-2 text-left"
                        >
                          <span className="mt-[1px]">
                            <CommentPin n={i + 1} />
                          </span>
                          <span className="flex min-w-0 flex-1 flex-col items-start gap-1">
                            <span className="line-clamp-2 type-small leading-snug text-ink">
                              {c.text}
                            </span>
                            <span className="flex max-w-full flex-wrap items-center gap-1.5">
                              <span
                                className={cn(
                                  QUOTE_TAG,
                                  'font-mono text-[11px]',
                                )}
                              >
                                {name} · {lineLabel(c)}
                              </span>
                              {(() => {
                                const issue =
                                  dest === 'github'
                                    ? commentGithubIssue(c, reviewedHead)
                                    : null;

                                if (issue) {
                                  return (
                                    <span className="truncate rounded bg-warning-soft px-1.5 py-px text-[10.5px] font-medium text-warning-ink">
                                      {issue}
                                    </span>
                                  );
                                }

                                return c.stage && c.stage !== 'unstaged' ? (
                                  <span className="truncate type-caption text-muted-soft">
                                    {c.base ?? c.stage}
                                  </span>
                                ) : null;
                              })()}
                            </span>
                          </span>
                        </button>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label="Delete comment"
                          title="Delete comment"
                          className="mt-2 mr-2 shrink-0 rounded-full text-muted-soft opacity-0 transition-opacity group-hover:opacity-100 hover:text-error-ink focus-visible:opacity-100"
                          onClick={() => review.removeComment(c.id)}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {quotes.length > 0 && (
                <div className="px-0.5 type-caption text-muted-ink">
                  {quotes.length} from the thread
                </div>
              )}
              {dest === 'agent' && running && (
                <p className="px-0.5 type-caption text-muted-ink">
                  Send when the agent finishes working.
                </p>
              )}
              {dest === 'github' && blocked && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-(--radius-control) border border-warning-ink/25 bg-warning-soft px-2.5 py-2 text-[12px] leading-snug text-warning-ink"
                >
                  <AlertTriangleIcon size={14} className="mt-0.5 shrink-0" />
                  <span>{blocked}</span>
                </div>
              )}
              {postError && <div className={ERROR_BANNER}>{postError}</div>}
              <div className="rounded-(--radius-control) border border-hairline bg-surface transition-shadow focus-within:ring-1 focus-within:ring-hairline">
                <textarea
                  value={summary}
                  disabled={posting}
                  rows={2}
                  autoFocus
                  aria-label="Review note"
                  placeholder={
                    dest === 'github' && pr
                      ? `Leave a review summary on PR #${pr.number}…`
                      : 'Add a note for the agent…'
                  }
                  className="block w-full resize-none bg-transparent px-3 pt-2.5 pb-1.5 text-[12.5px] leading-[1.45] text-ink placeholder:text-muted-soft focus:outline-none"
                  onChange={e => updateSummary(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      setOpen(false);
                    }

                    if (isShortcut('submit-field', e)) {
                      e.preventDefault();
                      submit();
                    }
                  }}
                />

                <div className="flex items-center justify-end gap-2 px-2 pb-2">
                  <span className="mr-auto px-1 type-caption text-muted-soft">
                    {shortcutHint('submit-field', '↵', {spaced: true})}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setOpen(false)}
                  >
                    Cancel
                  </Button>
                  <Button size="sm" disabled={!canSubmit} onClick={submit}>
                    {posting && (
                      <LoaderIcon size={13} className="animate-spin" />
                    )}
                    {dest === 'github' ? (
                      <>
                        <span>Post to GitHub</span>
                        <ExternalLinkIcon size={12} />
                      </>
                    ) : (
                      'Send to agent'
                    )}
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
