import {
  type MemoryLearned,
  memoryScopeKey,
  type RecalledEntry,
} from '@n8n-werk/protocol';
import {stripHandoff} from '@n8n-werk/protocol/host-api/bots';
import type {
  ModelPricing,
  ThreadTopic,
} from '@n8n-werk/protocol/host-api/types';
import {SHOW_VIEW} from '@n8n-werk/protocol/host-api/view-tool';
import {
  ArrowDownIcon,
  BotIcon,
  CalendarClockIcon,
  CircleAlertIcon,
  GaugeIcon,
  ShieldAlertIcon,
  SquareIcon,
  ZapIcon,
} from 'lucide-react';
import {
  createContext,
  isValidElement,
  memo,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {ReactNode} from 'react';

import {BOT_GUTTER, BOT_ROW, COLUMN_GUTTER} from '@/components/bot-row';
import {CopyButton} from '@/components/copy-button';
import {CostTag} from '@/components/cost-tag';
import {ChevronRightIcon, ForkIcon, SpinnerIcon} from '@/components/icons';
import {Markdown} from '@/components/markdown';
import {Mascot} from '@/components/mascot';
import {Button} from '@/components/ui/button';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {ArtifactCard} from '@/features/artifacts';
import type {WaitingSource} from '@/features/bots/bot-tree';
import {parseGitErrorFixPrompt} from '@/features/changes/git-error-summary';
import {StartedThreadsCard} from '@/features/threads/started-card';
import {parsePinnedTaskMessage} from '@/features/todos/task-draft-pin-store';
import {useReducedMotion, useAccessibility} from '@/lib/accessibility';
import {parseCommentsMessage} from '@/lib/comments-message';
import {costLabel, hasSubscriptionCost, totalCost} from '@/lib/cost';
import {deferred} from '@/lib/deferred';
import {scrollBehavior, flash} from '@/lib/motion';
import {parsePageCommentsMessage} from '@/lib/page-comments-message';
import {parsePreviewErrorMessage} from '@/lib/preview-error-message';
import {parseReviewMessage} from '@/lib/review-message';
import {cn} from '@/lib/utils';
import {
  BUILT_IN_PHRASES,
  isRotatingWords,
  markWorkingWordsHintSeen,
  useWorkingPhrases,
  useWorkingWords,
  useWorkingWordsHintSeen,
} from '@/lib/working-words';

import {ActivityGroup, Dot} from './activity-group';
import {AgentsCard} from './agent-row';
import {ApprovalBatchCard, ApprovalCard} from './approval-card';
import {BoardStageMessage} from './board-stage-message';
import {AskedBotRow, AskedBotsWaiting, BotName, PeerMessage} from './bot-peers';
import {type BotPeer, BotPeersContext} from './bot-peers-context';
import {BotThreadMessage} from './bot-thread-message';
import {botSteps, groupBotItems} from './bot-turns';
import {CommentsMessageCard} from './comments-message';
import {type CommitOutcome, commitOutcomes} from './commit-outcomes';
import {CommitRequestCard} from './commit-request';
import {EditableUserMessage} from './editable-user-message';
import {
  type Expanded,
  ExpandedContext,
  expandedFor,
  newExpanded,
  setWorked,
  workedOpen,
} from './expanded';
import {GitErrorRequestCard} from './git-error-request';
import {
  formatDuration,
  type GroupCache,
  type Grouped,
  groupedPrefixOf,
  groupItems,
  groupItemsCached,
} from './group-items';
import {jobIndex, JobIndexContext, sameJobIndex} from './job-refs';
import {KeyErrorCard} from './key-error-card';
import {type KeyFix, KeyFixContext} from './key-fix';
import {LiveProposals, liveProposalIds} from './live-proposals';
import {McpUpdate} from './mcp-update';
import {MemoryChip, MemoryDivider} from './memory-chips';
import {MemoryMarks} from './memory-marks';
import {memoryProposalsIn, projectMemorySaves} from './memory-proposals';
import {type MemoryItem, memorySummary} from './memory-summary';
import {learnedByTurn} from './memory-turns';
import {PageCommentsRequestCard} from './page-comments-request';
import {parseBoardStageMessage} from './parse-board-stage-message';
import {PreviewErrorRequestCard} from './preview-error-request';
import {ProjectMemoryCard, ProjectMemorySaved} from './project-memory-card';
import {ProposalCard} from './proposal-card';
import {QuestionCard} from './question-card';
import {type ResolveOutcome, resolveOutcomes} from './resolve-outcomes';
import {ResolveRequestCard} from './resolve-request';
import {ReviewMessageCard} from './review-message';
import {SentAttachment, SentImageChip} from './sent-attachments';
import {SentTaskPinCard} from './sent-task-pin';
import {startedThreadIds} from './started-thread-ids';
import {StartedThreadsWaiting} from './started-waiting';
import {ThreadMessage} from './thread-message';
import {ThreadReportCard} from './thread-report-card';
import {ThreadStartedCard} from './thread-started-card';
import {ThreadIdContext} from './tool-detail';
import {clearTopicJump, peekTopicJump, TOPIC_JUMP_EVENT} from './topic-jump';
import {TopicRail} from './topic-rail';
import {
  TranscriptNotice,
  type TranscriptNoticeAction,
} from './transcript-notice';
import {
  type Answer,
  awaitingUser,
  type Item,
  type ModelStatus,
  snapshotsOf,
} from './transcript-reducer';
import {useLearned} from './use-learned';
import {
  firstVisibleTurn,
  type FollowEnd,
  KEEP_PLACE_BUFFER,
  type Place,
  places,
  turnEl,
  useFollowEnd,
  useKeepPlace,
  viewTop,
} from './use-transcript-scroll';
import {UserMessageText} from './user-message-text';

const ViewCard = deferred(() =>
  import('@/features/views/view-card').then(m => m.ViewCard),
);

const WORKING_INTERVAL_MS = 4000;

/**
 * In a bot's conversation, the user's messages in a row sit as close as the bot's bubbles do (the column's gap), not
 * with each one's `my-2` added on both sides: next to each other in a turn, across turns, and the ones sent while it
 * works.
 */
const STACK_USER_BUBBLES = cn(
  '[&_[data-user-bubble]+[data-user-bubble]]:-mt-2',
  '[&>:has(>[data-user-bubble]:last-child)+*>[data-user-bubble]:first-child]:-mt-2',
  '[&>:has(>[data-user-bubble]:last-child)+[data-user-bubble]]:-mt-2',
);

/** Only mount the timer when the user wants rotating words. */
function RotatingWords({lines}: {lines: readonly string[]}) {
  const [index, setIndex] = useState(() =>
    lines.length > 0 ? Math.floor(Math.random() * lines.length) : 0,
  );

  useEffect(() => {
    if (lines.length < 2) return;

    const id = setInterval(() => {
      setIndex(
        i =>
          (i + 1 + Math.floor(Math.random() * (lines.length - 1))) %
          lines.length,
      );
    }, WORKING_INTERVAL_MS);

    return () => clearInterval(id);
  }, [lines]);

  if (lines.length === 0) return null;

  return (
    <span aria-hidden="true" className="max-w-full truncate sm:max-w-sm">
      {lines[index % lines.length]}
    </span>
  );
}

function WorkingLabel({
  startedAt,
  status,
  onEdit,
}: {
  startedAt?: number;
  status?: ModelStatus | null;
  onEdit?: () => void;
}) {
  const words = useWorkingWords();
  const custom = useWorkingPhrases();
  const reduced = useReducedMotion();
  const rotate = isRotatingWords(words) && !reduced;

  return (
    <>
      <Mascot
        size={24}
        animated={false}
        expression={rotate ? 'thinking' : 'default'}
      />
      {rotate ? (
        <RotatingWords
          key={words}
          lines={words === 'custom' ? custom : BUILT_IN_PHRASES}
        />
      ) : (
        words !== 'off' && <span aria-hidden="true">Thinking…</span>
      )}
      {rotate && startedAt !== undefined && <TurnClock startedAt={startedAt} />}
      {status && <ModelStatusNote status={status} reduced={!rotate} />}
      {words === 'playful' && rotate && !status && onEdit && (
        <WorkingWordsHint onEdit={onEdit} />
      )}
    </>
  );
}

/** Announce a change of state once. Keep streamed text and timers out of the live region. */
function TurnStatus({
  running,
  awaiting,
  retrying,
  items,
  lastUser,
}: {
  running: boolean;
  awaiting: ReturnType<typeof awaitingUser>;
  retrying: boolean;
  items: Item[];
  lastUser?: string;
}) {
  const {announceProgress} = useAccessibility();
  const region = useRef<HTMLSpanElement>(null);
  const previous = useRef({running: false, lastUser});

  useEffect(() => {
    const before = previous.current;
    previous.current = {running, lastUser};

    const setMessage = (text: string) => {
      if (region.current && region.current.textContent !== text)
        region.current.textContent = text;
    };

    if (running) {
      if (awaiting === 'answers') setMessage('Waiting for your answers.');
      else if (awaiting === 'approval')
        setMessage('Waiting for your approval.');
      else setMessage(retrying ? 'Retrying the request.' : 'Working.');
    } else if (before.running) {
      const end = items.at(-1);
      const notice = end?.kind === 'turn-end' ? items.at(-2) : end;
      // A stop before the first token removes the prompt and restores the previous turn.
      if (
        lastUser !== before.lastUser ||
        (end?.kind === 'turn-end' && end.stopped)
      )
        setMessage('Response stopped.');
      else if (notice?.kind === 'notice')
        setMessage(notice.tone === 'error' ? '' : notice.text);
      else setMessage('Response complete.');
    }
  }, [running, awaiting, retrying, items, lastUser]);

  return (
    <span
      ref={region}
      role={announceProgress ? 'status' : undefined}
      aria-atomic="true"
      className="sr-only"
    />
  );
}

const SLOW_WAIT_MS = 20_000;

/** A turn shorter than this shows no clock, so quick answers read as they do today. */
const TURN_CLOCK_AFTER_MS = 60_000;

/** Whole minutes, the way the sidebar counts them: "3m", "1h 5m". */
function elapsedMinutes(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;

  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * How long the running turn has worked, after the working line once it passes a minute, in whole minutes so it doesn't
 * tick. Hovering it gives the exact time and when the turn started.
 */
function TurnClock({startedAt}: {startedAt: number}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let intervalId: ReturnType<typeof setInterval> | null = null;
    const waitMs = Math.max(0, TURN_CLOCK_AFTER_MS - (Date.now() - startedAt));
    const startId = setTimeout(() => {
      setNow(Date.now());
      intervalId = setInterval(() => {
        if (!document.hidden) setNow(Date.now());
      }, 15_000);
    }, waitMs);

    return () => {
      clearTimeout(startId);
      if (intervalId) clearInterval(intervalId);
    };
  }, [startedAt]);

  const elapsedMs = Math.max(0, now - startedAt);
  if (elapsedMs < TURN_CLOCK_AFTER_MS) return null;
  const started = new Date(startedAt).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex cursor-default items-center gap-1.5 text-muted-soft tabular-nums" />
        }
      >
        <span aria-hidden="true">·</span>
        <span>{elapsedMinutes(elapsedMs)}</span>
      </TooltipTrigger>
      <TooltipContent>
        Working for {formatDuration(elapsedMs)}, since {started}
      </TooltipContent>
    </Tooltip>
  );
}

/** Inline note next to `Thinking…` when a model request is slow to answer or retrying. */
function ModelStatusNote({
  status,
  reduced,
}: {
  status: ModelStatus;
  reduced: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (reduced) {
      if (status.phase !== 'waiting' || status.attempt > 1) return;
      const target = status.at + SLOW_WAIT_MS;
      const id = setTimeout(
        () => setNow(Math.max(Date.now(), target)),
        Math.max(0, target - Date.now()),
      );

      return () => clearTimeout(id);
    }

    const id = setInterval(() => {
      if (!document.hidden) setNow(Date.now());
    }, 1_000);

    return () => clearInterval(id);
  }, [reduced, status.at, status.phase, status.attempt]);

  const elapsedMs = Math.max(0, now - status.at);

  if (status.phase === 'retrying') {
    const remainingSec = Math.max(
      0,
      Math.ceil(((status.delayMs ?? 0) - elapsedMs) / 1_000),
    );

    const reason = status.reason ? `${status.reason} · ` : '';
    const timing =
      !reduced && remainingSec > 0
        ? `retrying in ${remainingSec}s`
        : 'retrying';

    return (
      <span className="inline-flex items-center gap-1.5 text-warning-ink tabular-nums">
        <span aria-hidden="true" className="text-muted-soft">
          ·
        </span>
        <span>
          {reason}
          {timing} ({status.attempt}/{status.maxAttempts})
        </span>
      </span>
    );
  }

  if (status.attempt > 1) {
    const secs = Math.floor(elapsedMs / 1_000);
    const suffix = !reduced && elapsedMs >= SLOW_WAIT_MS ? ` · ${secs}s` : '';

    return (
      <span className="inline-flex items-center gap-1.5 text-muted-soft tabular-nums">
        <span aria-hidden="true">·</span>
        <span>
          Retrying ({status.attempt}/{status.maxAttempts}){suffix}
        </span>
      </span>
    );
  }

  if (elapsedMs < SLOW_WAIT_MS) return null;

  return (
    <span className="inline-flex items-center gap-1.5 text-muted-soft tabular-nums">
      <span aria-hidden="true">·</span>
      <span>
        {reduced
          ? 'Waiting for response'
          : `Waiting for response (${Math.floor(elapsedMs / 1_000)}s)`}
      </span>
    </span>
  );
}

/** Once ever, next to the n8n puns: a way to switch them off in settings, or to keep them and never see this again. */
function WorkingWordsHint({onEdit}: {onEdit: () => void}) {
  const seen = useWorkingWordsHintSeen();
  if (seen) return null;

  return (
    <span className="inline-flex items-center gap-0.5">
      <Button
        variant="ghost"
        size="xs"
        className="font-normal text-muted-soft"
        aria-label="Edit spinner words"
        onClick={() => {
          markWorkingWordsHintSeen();
          onEdit();
        }}
      >
        Edit
      </Button>
      <Button
        variant="ghost"
        size="xs"
        className="font-normal text-muted-soft"
        aria-label="Dismiss spinner words hint"
        onClick={markWorkingWordsHintSeen}
      >
        Dismiss
      </Button>
    </span>
  );
}

/** Continues the open thread's interrupted turn; absent where that isn't possible, e.g. in a subagent's transcript. */
const ResumeContext = createContext<(() => void) | undefined>(undefined);

/** Continues after the user stopped a turn, offered only on the transcript's last item (by its id); absent where it can't. */
const ContinueStoppedContext = createContext<
  {lastId: string | undefined; onContinue: () => void} | undefined
>(undefined);

/** Continues a turn that failed in the model call; absent where it can't, e.g. in a subagent's transcript. */
const RetryContext = createContext<(() => void) | undefined>(undefined);
/** The id of the reply being streamed, if any, so its unfinished code block isn't highlighted on every token. */
const StreamingContext = createContext<string | undefined>(undefined);
/** Whether this is a bot's conversation, where threads it starts are its tasks: "Messaged" rather than "Thread". */
const InBotContext = createContext(false);
/**
 * In a bot's conversation, its color as hex (the user's bubbles are tinted with it) and its name (for whose reply a
 * quote of one was).
 */
const BotColorContext = createContext<{color?: string; name?: string}>({});
/** In a bot's conversation, its face: on the left of everything it says or does, as in a group chat. */
const BotAvatarContext = createContext<ReactNode>(null);

/** The id of the transcript's latest "Worked for…" block, whose work stays rendered while it's folded. */
const LatestWorkedContext = createContext<string | undefined>(undefined);

/** Condenses a thread whose context window filled up into observations and continues from them; absent where it can't. */
const CondenseContext = createContext<(() => void) | undefined>(undefined);

/** Opens the composer's model picker so the user can switch models after a safety limit or block. */
const SwitchModelContext = createContext<(() => void) | undefined>(undefined);

/** The thread's currently selected model, so a safety notice can show when the user switched models before continuing. */
const CurrentModelContext = createContext<
  {id: string; name: string} | undefined
>(undefined);

/** What became of each commit request, by its message's id, and whether the thread is still working on it. */
const CommitsContext = createContext<{
  outcomes: Map<string, CommitOutcome>;
  running: boolean;
}>({
  outcomes: new Map(),
  running: false,
});

/** What became of each conflict-resolution request, by its message's id, and whether the thread is still working on it. */
const ResolvesContext = createContext<{
  outcomes: Map<string, ResolveOutcome>;
  running: boolean;
}>({
  outcomes: new Map(),
  running: false,
});

export function TranscriptView({
  threadId = null,
  items,
  running,
  modelStatus = null,
  turnStartedAt,
  pricing,
  onShowCost,
  onFork,
  onRewind,
  onResume,
  onContinue,
  onRetry,
  onCondense,
  onSwitchModel,
  currentModel,
  onRetryMemory,
  keyFix,
  onAnswer,
  header,
  startedByHeader,
  pinned,
  footer,
  onEditWorkingWords,
  bot,
  topics,
  loading = false,
  hasEarlierEvents = false,
  loadingEarlierEvents = false,
  omittedFinishedTurns = 0,
  onLoadEarlierEvents,
}: {
  /** The thread shown. Its artifacts' cards come from the ArtifactsContext around it. */
  threadId?: string | null;
  items: Item[];
  running: boolean;
  /** Live wait/retry state for the in-flight model call, shown inline next to Thinking… */
  modelStatus?: ModelStatus | null;
  /** When the running turn started, in ms since the epoch; shows how long it has worked once that passes a minute. */
  turnStartedAt?: number;
  /** Prices for showing what each turn cost; null hides costs. */
  pricing: ModelPricing | null;
  /** Opens the cost breakdown of the turn that has `turnsAfter` turns after it. */
  onShowCost?: (turnsAfter: number) => void;
  /** Starts a new thread with the first `turns` turns of this one; absent hides the fork buttons. */
  onFork?: (turns: number) => void;
  /** Rewinds this thread in place to its first `turns` turns and resends `text`. */
  onRewind?: (turns: number, text: string) => void;
  /** Continues a turn that was interrupted; absent hides the button. */
  onResume?: () => void;
  /** Continues a turn the user stopped; absent hides the button. */
  onContinue?: () => void;
  /** Continues a turn that failed in the model call; absent hides the button. */
  onRetry?: () => void;
  /** Continues a turn that filled the context window from observations; absent hides the button. */
  onCondense?: () => void;
  /** Opens the composer's model picker (offered on safety notices); absent hides the button. */
  onSwitchModel?: () => void;
  /** The thread's currently selected model, so a safety notice can reflect a model switch before continuing. */
  currentModel?: {id: string; name: string};
  /** Retries a failed observational memory save on the latest turn; absent hides the Retry button. */
  onRetryMemory?: () => void;
  /** Fixes a rejected API key from its error; absent shows the error without a fix. */
  keyFix?: KeyFix;
  onAnswer: Answer;
  /** True when the host only sent the latest tail of a huge thread and earlier pages can be fetched. */
  hasEarlierEvents?: boolean;
  /** True while an earlier page of events is being fetched from the host. */
  loadingEarlierEvents?: boolean;
  /** Number of finished turns omitted before `items[0]` when only a tail page is loaded. */
  omittedFinishedTurns?: number;
  /** Loads the next earlier page of events from the host and prepends them. */
  onLoadEarlierEvents?: () => void | Promise<boolean>;
  /** Shown above the first turn, e.g. where an imported thread came from; hidden while earlier turns aren't loaded. */
  header?: ReactNode;
  startedByHeader?: ReactNode;
  /** Stays stuck to the top of the scroll area over the turns, e.g. a bot's name; shown however far back it's loaded. */
  pinned?: ReactNode;
  /** Shown after the last turn, e.g. a quiet marker at the end of a read-only archived thread. */
  footer?: ReactNode;
  /** Opens the setting for what the working row says; absent hides its one-time hint. */
  onEditWorkingWords?: () => void;
  /** A bot's conversation: its turns read as messages, with one line saying what it's doing (see `bot-turns.ts`). */
  bot?: BotLook;
  /** Topic checkpoints for the right-edge scrub rail (absent on single-topic threads and nested transcripts). */
  topics?: readonly ThreadTopic[];
  /** True while the thread's transcript is still loading from the host. */
  loading?: boolean;
}) {
  const end = useRef<HTMLDivElement>(null);
  const [endEl, setEndEl] = useState<HTMLDivElement | null>(null);
  const setEndRef = useCallback((el: HTMLDivElement | null) => {
    end.current = el;
    setEndEl(el);
  }, []);

  // Stable callbacks, so memoized rows don't re-render when the parent passes new closures.
  const showCost = useLatest(onShowCost);
  const answer = useLatest(onAnswer) as Answer;
  const fork = useLatest(onFork);
  const rewind = useLatest(onRewind);
  const retryMemory = useLatest(onRetryMemory);
  const top = useRef<HTMLDivElement>(null);

  // What the user opened, kept per thread so it survives the fold and coming back to the thread.
  const expanded = useMemo(
    () => (threadId ? expandedFor(threadId) : newExpanded()),
    [threadId],
  );

  const groupWithCache = useMemo(() => {
    const cache: {current: GroupCache | null} = {current: null};

    return (list: Item[], fn: typeof groupItems, finishedBefore: number) =>
      groupItemsCached(list, cache, fn, finishedBefore);
  }, []);

  const isBot = bot !== undefined;
  // Kept as one object while the bot's look holds, so the memoized rows that read it don't re-render.
  const botColor = useMemo(
    () => ({color: bot?.color, name: bot?.name}),
    [bot?.color, bot?.name],
  );

  const grouped = useMemo(
    () =>
      groupWithCache(
        items,
        isBot ? groupBotItems : groupItems,
        omittedFinishedTurns,
      ),
    [groupWithCache, items, isBot, omittedFinishedTurns],
  );

  const lastWorked = grouped.findLast(g => g.kind === 'worked')?.id;
  const lastItem = items.at(-1);
  const streamingId =
    running && lastItem?.kind === 'assistant' ? lastItem.id : undefined;

  const segmentsWithCache = useMemo(() => {
    const cache: {current: SegmentCache | null} = {current: null};

    return (rows: Grouped[]) => segmentsOfCached(rows, cache);
  }, []);

  const segments = useMemo(
    () => segmentsWithCache(grouped),
    [segmentsWithCache, grouped],
  );

  // Initial turn count for a thread: latest few turns, or enough to include a saved scroll place plus buffer.
  const initialShownFor = (
    id: string | null,
    total: number,
    omitted: number,
  ) => {
    const saved = id ? places.get(id) : undefined;

    if (saved && total > 0) {
      const localTurn = saved.turn - omitted;

      if (localTurn >= 0 && localTurn < total) {
        return Math.max(FIRST_TURNS, total - localTurn + KEEP_PLACE_BUFFER);
      }
    }

    return FIRST_TURNS;
  };

  const [shown, setShown] = useState(() =>
    initialShownFor(threadId, segments.length, omittedFinishedTurns),
  );

  const [shownFor, setShownFor] = useState(threadId);
  const loadingKey =
    loading && segments.length === 0 ? (threadId ?? '__loading__') : null;

  const [shownLoadingKey, setShownLoadingKey] = useState<string | null>(null);
  const showLoading = loadingKey !== null && shownLoadingKey === loadingKey;

  // Delay the "Loading thread…" spinner slightly so fast opens (<150ms) never flash an empty loading state.
  useEffect(() => {
    if (loadingKey === null) return;

    const timer = setTimeout(() => setShownLoadingKey(loadingKey), 150);

    return () => clearTimeout(timer);
  }, [loadingKey]);

  // Another thread starts from its latest few turns (or its saved place), set before rendering so the old count is never drawn for it.
  if (shownFor !== threadId) {
    setShownFor(threadId);
    setShown(initialShownFor(threadId, segments.length, omittedFinishedTurns));
  }

  // Sending a message or opening another thread jumps to the end, even from up the transcript.
  // Initial load of an uncached thread (`undefined -> lastUser`) is NOT a new message and must not cancel a saved-place restore.
  const lastUser = items.findLast(item => item.kind === 'user')?.id;
  const [restart, setRestart] = useState({threadId, lastUser, seq: 0});

  if (
    restart.threadId !== threadId ||
    (restart.lastUser !== undefined &&
      lastUser !== undefined &&
      restart.lastUser !== lastUser)
  ) {
    setRestart({threadId, lastUser, seq: restart.seq + 1});
  } else if (restart.lastUser !== lastUser) {
    setRestart({...restart, lastUser});
  }

  const snapshots = snapshotsOf(items);
  const approvalItems = snapshots?.approvals ?? items;
  const awaiting = useMemo(() => awaitingUser(approvalItems), [approvalItems]);
  // Back at the end, earlier turns brought in by scrolling up are let go again, so a long read doesn't stay mounted.
  const atEnd = useCallback(
    () => setShown(n => (n > TURNS_SHOWN ? TURNS_SHOWN : n)),
    [],
  );

  const onJumpToEnd = useCallback(() => {
    if (threadId) places.delete(threadId);
  }, [threadId]);

  const liveAnchor = useRef<Place | null>(null);
  const restoredJustNow = useRef(false);
  const getAnchor = useCallback(() => liveAnchor.current, []);

  const setAnchor = useCallback((place: Place | null) => {
    liveAnchor.current = place;
  }, []);

  const onPlaceRestored = useCallback((place: Place) => {
    liveAnchor.current = place;
    restoredJustNow.current = true;
  }, []);

  const [unfollowTick, setUnfollowTick] = useState(0);

  const onUnfollow = useCallback((scroller: Element) => {
    liveAnchor.current = firstVisibleTurn(end.current, scroller);
    setUnfollowTick(n => n + 1);
  }, []);

  const {follow, away} = useFollowEnd(
    end,
    String(restart.seq),
    atEnd,
    onJumpToEnd,
    onUnfollow,
  );

  const observeTurn = useTurnObserver(follow, threadId);

  const [pendingTurn, setPendingTurn] = useState<{
    threadId: string;
    turn: number;
  } | null>(null);

  // Track the last omittedFinishedTurns value at which a jump triggered load-earlier so a failed
  // load-earlier request (where omittedFinishedTurns doesn't decrease) stops retrying instead of looping.
  const jumpLoadAttempt = useRef<{
    threadId: string;
    omitted: number;
    sawLoading: boolean;
  } | null>(null);

  const jumpToTurn = useCallback(
    (turnIndex: number) => {
      if (segments.length === 0 || !threadId) return;

      // Target turn is in an omitted earlier page: queue it and start loading earlier events.
      if (turnIndex < omittedFinishedTurns) {
        setPendingTurn({threadId, turn: turnIndex});

        if (hasEarlierEvents && onLoadEarlierEvents && !loadingEarlierEvents) {
          jumpLoadAttempt.current = {
            threadId,
            omitted: omittedFinishedTurns,
            sawLoading: false,
          };

          onLoadEarlierEvents();
        }

        return;
      }

      jumpLoadAttempt.current = null;

      const localIdx = Math.max(
        0,
        Math.min(turnIndex - omittedFinishedTurns, segments.length - 1),
      );

      const needed = segments.length - localIdx + KEEP_PLACE_BUFFER;
      setShown(n => (n < needed ? needed : n));
      setPendingTurn({threadId, turn: omittedFinishedTurns + localIdx});
    },
    [
      threadId,
      segments.length,
      omittedFinishedTurns,
      hasEarlierEvents,
      loadingEarlierEvents,
      onLoadEarlierEvents,
    ],
  );

  // Pick up topic jumps dispatched from the sidebar hover card (same thread or after opening another thread).
  useEffect(() => {
    const check = () => {
      const target = peekTopicJump(threadId);

      if (
        target !== null &&
        segments.length > 0 &&
        target < omittedFinishedTurns + segments.length
      ) {
        if (threadId) clearTopicJump(threadId, target);
        jumpToTurn(target);
      }
    };

    check();
    window.addEventListener(TOPIC_JUMP_EVENT, check);

    return () => window.removeEventListener(TOPIC_JUMP_EVENT, check);
  }, [threadId, segments.length, omittedFinishedTurns, jumpToTurn]);

  useEffect(() => {
    if (!pendingTurn || !threadId) return;

    // Thread changed while a jump was pending: clear it so it cannot carry over to the next thread.
    if (pendingTurn.threadId !== threadId) {
      jumpLoadAttempt.current = null;
      let cancelled = false;

      const raf = requestAnimationFrame(() => {
        if (!cancelled) setPendingTurn(null);
      });

      return () => {
        cancelled = true;
        cancelAnimationFrame(raf);
      };
    }

    const targetTurn = pendingTurn.turn;

    // Keep loading earlier pages until the target turn is within the loaded tail.
    if (
      targetTurn < omittedFinishedTurns &&
      hasEarlierEvents &&
      onLoadEarlierEvents
    ) {
      const attempt = jumpLoadAttempt.current;

      if (loadingEarlierEvents) {
        if (attempt && attempt.threadId === threadId) {
          attempt.sawLoading = true;
        }

        return;
      }

      // If a previous load attempt finished without reducing omittedFinishedTurns, it failed: stop retrying.
      if (
        attempt &&
        attempt.threadId === threadId &&
        attempt.sawLoading &&
        attempt.omitted === omittedFinishedTurns
      ) {
        jumpLoadAttempt.current = null;
        clearTopicJump(threadId, targetTurn);
        let cancelled = false;

        const raf = requestAnimationFrame(() => {
          if (!cancelled) setPendingTurn(null);
        });

        return () => {
          cancelled = true;
          cancelAnimationFrame(raf);
        };
      }

      jumpLoadAttempt.current = {
        threadId,
        omitted: omittedFinishedTurns,
        sawLoading: false,
      };

      onLoadEarlierEvents();

      return;
    }

    jumpLoadAttempt.current = null;
    let cancelled = false;

    const raf = requestAnimationFrame(() => {
      if (cancelled) return;

      if (targetTurn < omittedFinishedTurns) {
        setPendingTurn({threadId, turn: omittedFinishedTurns});

        return;
      }

      const localIdx = Math.max(
        0,
        Math.min(targetTurn - omittedFinishedTurns, segments.length - 1),
      );

      const needed = segments.length - localIdx + KEEP_PLACE_BUFFER;

      if (shown < needed) {
        setShown(needed);

        return;
      }

      const el = turnEl(end.current, targetTurn);
      if (!el) return;
      flash(el);
      clearTopicJump(threadId, targetTurn);
      setPendingTurn(null);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
    };
  }, [
    pendingTurn,
    shown,
    segments.length,
    omittedFinishedTurns,
    hasEarlierEvents,
    loadingEarlierEvents,
    onLoadEarlierEvents,
    threadId,
  ]);

  // Bots this one asked that haven't answered: what they're stuck on goes at the foot of the chat.
  const askedOpen = useMemo(
    () =>
      isBot
        ? [
            ...new Set(
              grouped.flatMap(g =>
                g.kind === 'asked-bot' && !g.answered
                  ? [((g.call.input ?? {}) as {bot?: string}).bot ?? '']
                  : [],
              ),
            ),
          ].filter(Boolean)
        : [],
    [grouped, isBot],
  );

  // Threads this bot started: what they wait on goes at the foot of the chat too, as they're rarely opened.
  const startedIds = useStable(
    useMemo(() => (isBot ? startedThreadIds(grouped) : []), [grouped, isBot]),
    (a, b) => a.length === b.length && a.every((id, i) => id === b[i]),
  );

  // Direct handoffs and started threads already have their own approval cards.
  const teamWaiting = useMemo(() => {
    if (!bot?.delegatedWaiting?.length) return [];
    const shown = new Set(startedIds);

    for (const name of askedOpen) {
      const peer = bot.peers?.find(
        p => p.name.trim().toLowerCase() === name.trim().toLowerCase(),
      );

      if (peer) shown.add(peer.threadId);
    }

    return bot.delegatedWaiting.filter(source => !shown.has(source.threadId));
  }, [askedOpen, bot, startedIds]);

  const learned = useLearned(threadId);
  const learnedIn = useMemo(
    () => learnedByTurn(learned, segments),
    [learned, segments],
  );

  const stopId = useMemo(() => lastStopId(items), [items]);
  const commitItems = snapshots?.commits ?? items;
  const resolveItems = snapshots?.resolves ?? items;
  const proposalItems = snapshots?.proposals ?? items;
  const jobItems = snapshots?.jobs ?? items;

  // Snapshot arrays stay referentially identical across ordinary text/tool deltas, skipping full scans during
  // streaming; `useStable` also keeps the previous object when a relevant event produces the same derived map/set.
  const commits = useStable(
    useMemo(
      () => ({outcomes: commitOutcomes(commitItems), running}),
      [commitItems, running],
    ),
    (a, b) => a.running === b.running && sameMap(a.outcomes, b.outcomes),
  );

  const resolves = useStable(
    useMemo(
      () => ({outcomes: resolveOutcomes(resolveItems), running}),
      [resolveItems, running],
    ),
    (a, b) => a.running === b.running && sameMap(a.outcomes, b.outcomes),
  );

  const liveProposals = useStable(
    useMemo(() => liveProposalIds(proposalItems), [proposalItems]),
    sameSet,
  );

  const jobs = useStable(
    useMemo(() => jobIndex(jobItems), [jobItems]),
    sameJobIndex,
  );

  // Only the latest turns are rendered; scrolling to the top brings in earlier ones.
  const hidden = Math.max(0, segments.length - shown);
  const prevHidden = useRef({threadId, hidden, segCount: segments.length});
  const prepending = useRef<{
    threadId: string | null;
    prevCount: number;
    prevHeight: number;
  } | null>(null);

  const captureAnchor = useCallback(() => {
    if (follow.following()) {
      liveAnchor.current = null;

      return;
    }

    const scroller = follow.scroller();
    if (!scroller) return;
    liveAnchor.current = firstVisibleTurn(end.current, scroller);
  }, [follow]);

  // Track whether the latest earlier-page request failed on this thread so auto-load stops retrying
  // and falls back to the manual "Load earlier messages" button until the reader retries or switches threads.
  const [failedLoadThread, setFailedLoadThread] = useState<string | null>(null);

  if (failedLoadThread !== null && failedLoadThread !== threadId) {
    setFailedLoadThread(null);
  }

  const autoLoadFailed =
    failedLoadThread !== null && failedLoadThread === threadId;

  // Clear stale prepend state when switching threads.
  useEffect(() => {
    if (prepending.current && prepending.current.threadId !== threadId) {
      prepending.current = null;
    }
  }, [threadId]);

  const handleLoadEarlier = useCallback(() => {
    if (!onLoadEarlierEvents || loadingEarlierEvents) return;
    setFailedLoadThread(null);
    captureAnchor();
    const scroller = follow.scroller();
    const requestThreadId = threadId;
    prepending.current = {
      threadId: requestThreadId,
      prevCount: segments.length,
      prevHeight: scroller?.scrollHeight ?? 0,
    };

    const result = onLoadEarlierEvents();

    if (result && typeof result.then === 'function') {
      void result.then(ok => {
        if (ok === false) {
          if (prepending.current?.threadId === requestThreadId) {
            prepending.current = null;
          }

          setFailedLoadThread(requestThreadId ?? '__thread__');
        }
      });
    }
  }, [
    onLoadEarlierEvents,
    loadingEarlierEvents,
    captureAnchor,
    follow,
    threadId,
    segments.length,
  ]);

  // Runs before the follow/anchor layout effect below so a saved place holds following before paint.
  useKeepPlace(
    end,
    follow,
    threadId,
    segments.length,
    omittedFinishedTurns,
    setShown,
    getAnchor,
    setAnchor,
    onPlaceRestored,
  );

  // When earlier events are prepended from the host, mount up to a page of the newly arrived turns right away.
  useLayoutEffect(() => {
    const p = prepending.current;
    if (!p || p.threadId !== threadId) return;
    const added = segments.length - p.prevCount;

    if (added > 0) {
      setShown(n => n + Math.min(added, TURNS_SHOWN));
    }
  }, [threadId, segments.length]);

  // Keeps the viewport pinned to the bottom when following, or anchored to the same turn when earlier turns prepend or unload above.
  useLayoutEffect(() => {
    const prev = prevHidden.current;
    prevHidden.current = {threadId, hidden, segCount: segments.length};

    const scroller = follow.scroller();
    if (!scroller) return;

    if (restoredJustNow.current) {
      restoredJustNow.current = false;

      return;
    }

    if (follow.following()) {
      liveAnchor.current = null;

      if (
        prepending.current &&
        prepending.current.threadId === threadId &&
        segments.length > prepending.current.prevCount
      ) {
        prepending.current = null;
      }

      if (follow.jumping()) {
        if (prev.threadId === threadId && hidden !== prev.hidden) {
          scroller.scrollTo({
            top: scroller.scrollHeight,
            behavior: scrollBehavior(),
          });
        }

        return;
      }

      const h = scroller.scrollHeight;
      scroller.scrollTop = h;
      follow.sync(h);

      return;
    }

    const prepended =
      prepending.current &&
      prepending.current.threadId === threadId &&
      segments.length > prepending.current.prevCount;

    if (prev.threadId === threadId && (hidden !== prev.hidden || prepended)) {
      const prevHeight = prepended
        ? prepending.current!.prevHeight
        : follow.lastHeight();

      if (prepended) prepending.current = null;

      const anchor = liveAnchor.current;

      if (anchor && !prepended) {
        const el = turnEl(end.current, anchor.turn, anchor.key);

        if (el) {
          scroller.scrollTop +=
            el.getBoundingClientRect().top - viewTop(scroller) - anchor.offset;

          follow.sync();
          liveAnchor.current = firstVisibleTurn(end.current, scroller);

          return;
        }
      }

      // Compensate by scrollHeight delta when earlier turns are prepended so the viewport stays anchored.
      const delta = scroller.scrollHeight - prevHeight;

      if (delta !== 0) {
        scroller.scrollTop += delta;
        follow.sync();
        liveAnchor.current = firstVisibleTurn(end.current, scroller);
      }
    }
  }, [follow, threadId, hidden, segments.length, items]);

  // A bot's work is never in view while it runs, so there's no place to keep when it folds.
  useKeepReading(
    end,
    follow,
    expanded,
    threadId,
    isBot ? undefined : lastWorked,
    setAnchor,
  );

  // Once the first few turns are on screen and the switch has settled, the rest of the first page renders in one go
  // when the main thread is idle (or sooner, from scrolling up). Skipped while an uncached thread has no turns yet.
  useEffect(() => {
    if (segments.length === 0 || shown >= TURNS_SHOWN) return;
    let live = true;

    const fill = () => {
      if (!live) return;
      captureAnchor();
      startTransition(() => setShown(n => Math.max(n, TURNS_SHOWN)));
    };

    if (typeof requestIdleCallback === 'function') {
      const idle = requestIdleCallback(fill, {timeout: FILL_WAIT_MS});

      return () => {
        live = false;
        cancelIdleCallback(idle);
      };
    }

    const timer = setTimeout(fill, FILL_WAIT_MS);

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [threadId, shown, segments.length, captureAnchor]);

  useEffect(() => {
    const el = top.current;
    const canAutoLoadEarlier =
      hidden === 0 &&
      !loading &&
      hasEarlierEvents &&
      Boolean(onLoadEarlierEvents) &&
      !loadingEarlierEvents;

    if (!el || (hidden === 0 && !canAutoLoadEarlier)) return;

    const scroller = follow.scroller();
    const root =
      scroller && scroller !== document.scrollingElement ? scroller : null;

    let intersecting = false;

    const tryLoad = () => {
      if (!intersecting) return;
      if (scroller && scroller.clientHeight === 0) return;

      if (hidden > 0) {
        captureAnchor();
        startTransition(() => setShown(n => n + TURNS_SHOWN));

        return;
      }

      // Wait until the reader scrolls up so overflowing tails don't eagerly fetch older pages on open;
      // if the loaded tail doesn't even fill the viewport (nothing to scroll up to), fill it right away.
      const canScroll =
        scroller != null && scroller.scrollHeight > scroller.clientHeight + 1;

      if (follow.following() && canScroll) return;

      if (autoLoadFailed) return;

      handleLoadEarlier();
    };

    const observer = new IntersectionObserver(
      ([entry]) => {
        intersecting = Boolean(entry?.isIntersecting);
        tryLoad();
      },
      {
        root,
        rootMargin: '240px 0px 0px 0px',
      },
    );

    observer.observe(el);

    // Enlarging the window can turn an overflowing transcript into an unscrollable one while
    // the top sentinel stays inside the 240px rootMargin (so IntersectionObserver won't re-fire).
    const ro =
      scroller && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => tryLoad())
        : null;

    if (ro && scroller) ro.observe(scroller);

    return () => {
      observer.disconnect();
      ro?.disconnect();
    };
  }, [
    hidden,
    loading,
    hasEarlierEvents,
    onLoadEarlierEvents,
    loadingEarlierEvents,
    away,
    unfollowTick,
    follow,
    autoLoadFailed,
    captureAnchor,
    handleLoadEarlier,
  ]);

  const outerPeers = useContext(BotPeersContext);
  const peers = bot?.peers ?? outerPeers;
  const continueStopped = useMemo(
    () => (running || !onContinue ? undefined : {lastId: stopId, onContinue}),
    [running, onContinue, stopId],
  );

  return (
    <InBotContext.Provider value={isBot}>
      <TurnStatus
        key={threadId}
        running={running}
        awaiting={awaiting}
        retrying={modelStatus?.phase === 'retrying'}
        lastUser={lastUser}
        items={items}
      />
      <BotColorContext.Provider value={botColor}>
        <BotAvatarContext.Provider value={bot?.avatar}>
          <BotPeersContext.Provider value={peers}>
            <ExpandedContext.Provider value={expanded}>
              <ResumeContext.Provider value={running ? undefined : onResume}>
                <ContinueStoppedContext.Provider value={continueStopped}>
                  <RetryContext.Provider value={running ? undefined : onRetry}>
                    <CondenseContext.Provider
                      value={running ? undefined : onCondense}
                    >
                      <SwitchModelContext.Provider
                        value={running ? undefined : onSwitchModel}
                      >
                        <CurrentModelContext.Provider value={currentModel}>
                          <KeyFixContext.Provider
                            value={running ? undefined : keyFix}
                          >
                            <CommitsContext.Provider value={commits}>
                              <ResolvesContext.Provider value={resolves}>
                                <LiveProposals.Provider value={liveProposals}>
                                  <ThreadIdContext.Provider
                                    value={threadId ?? undefined}
                                  >
                                    <JobIndexContext.Provider value={jobs}>
                                      <StreamingContext.Provider
                                        value={streamingId}
                                      >
                                        <LatestWorkedContext.Provider
                                          value={lastWorked}
                                        >
                                          {/* The `chat` container: whether a bot's face has room to hang beside the column (BOT_ROW).
                                      Disable browser scroll anchoring so it never fights our explicit scroll management. */}
                                          <div
                                            className="@container/chat [overflow-anchor:none]"
                                            // Whose replies a quote of one is (see features/comments).
                                            data-quote-bot={bot?.name}
                                          >
                                            <div
                                              className={cn(
                                                'mx-auto flex max-w-(--content-width) flex-col gap-3 pt-6 pb-4 max-md:pt-3 max-md:pb-3',
                                                COLUMN_GUTTER,
                                                // Set here, not inherited: a subagent's transcript nests inside a bot's.
                                                isBot
                                                  ? cn(
                                                      BOT_GUTTER,
                                                      STACK_USER_BUBBLES,
                                                    )
                                                  : '[--gutter:1.5rem]',
                                              )}
                                            >
                                              {pinned && (
                                                // Starts at the scroll area's edge, fading the turns out as they pass under it.
                                                // Hidden on mobile where MobileShell already shows the bot header.
                                                <div className="pointer-events-none sticky top-0 z-20 -mx-[var(--gutter,1.5rem)] -mt-6 flex justify-center bg-linear-to-b from-surface from-40% to-transparent px-[var(--gutter,1.5rem)] pt-3 pb-6 max-md:hidden">
                                                  {pinned}
                                                </div>
                                              )}
                                              {hidden > 0 ? (
                                                <div
                                                  ref={top}
                                                  className="h-px"
                                                />
                                              ) : hasEarlierEvents &&
                                                onLoadEarlierEvents ? (
                                                loadingEarlierEvents ? (
                                                  <div
                                                    ref={top}
                                                    role="status"
                                                    className="flex items-center justify-center gap-1.5 py-2 type-small text-muted-ink"
                                                  >
                                                    <SpinnerIcon size={12} />
                                                    Loading earlier messages…
                                                  </div>
                                                ) : autoLoadFailed ? (
                                                  <div
                                                    ref={top}
                                                    className="flex justify-center py-2"
                                                  >
                                                    <button
                                                      type="button"
                                                      onClick={
                                                        handleLoadEarlier
                                                      }
                                                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-surface-card px-3 py-1 type-small text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                                                    >
                                                      Load earlier messages
                                                    </button>
                                                  </div>
                                                ) : (
                                                  <div
                                                    ref={top}
                                                    className="h-px"
                                                  />
                                                )
                                              ) : (
                                                <>
                                                  {header}
                                                  {!(
                                                    loading &&
                                                    segments.length === 0
                                                  ) &&
                                                    !items.some(
                                                      item =>
                                                        item.kind === 'user' &&
                                                        item.intent?.kind ===
                                                          'thread' &&
                                                        item.intent.started,
                                                    ) &&
                                                    startedByHeader}
                                                </>
                                              )}
                                              {showLoading &&
                                                segments.length === 0 && (
                                                  <output className="flex items-center justify-center gap-2 py-4 type-small text-muted-ink">
                                                    <SpinnerIcon size={14} />
                                                    Loading thread…
                                                  </output>
                                                )}
                                              {segments
                                                .slice(hidden)
                                                .map((seg, i, visible) => {
                                                  const isLatest =
                                                    i === visible.length - 1;

                                                  const hasLastWorked =
                                                    lastWorked !== undefined &&
                                                    seg.items.some(
                                                      x =>
                                                        x.kind === 'worked' &&
                                                        x.id === lastWorked,
                                                    );

                                                  return (
                                                    <TurnRow
                                                      key={seg.key}
                                                      seg={seg}
                                                      turnIndex={
                                                        omittedFinishedTurns +
                                                        hidden +
                                                        i
                                                      }
                                                      isLatest={isLatest}
                                                      hasLastWorked={
                                                        hasLastWorked
                                                      }
                                                      threadId={threadId}
                                                      learned={learnedIn.get(
                                                        seg.key,
                                                      )}
                                                      isBot={isBot}
                                                      botAvatar={bot?.avatar}
                                                      pricing={pricing}
                                                      onShowCost={showCost}
                                                      onAnswer={answer}
                                                      onFork={fork}
                                                      onRewind={rewind}
                                                      onRetryMemory={
                                                        isLatest && !running
                                                          ? retryMemory
                                                          : undefined
                                                      }
                                                      observeTurn={observeTurn}
                                                    />
                                                  );
                                                })}
                                              {askedOpen.length > 0 && (
                                                <AskedBotsWaiting
                                                  names={askedOpen}
                                                />
                                              )}
                                              {(startedIds.length > 0 ||
                                                teamWaiting.length > 0) && (
                                                <StartedThreadsWaiting
                                                  sources={teamWaiting}
                                                  ids={startedIds}
                                                />
                                              )}
                                              {running &&
                                                bot?.sent?.map(m => (
                                                  <div
                                                    key={m.id}
                                                    data-sent
                                                    data-user-bubble
                                                    className="my-2 flex max-w-[80%] flex-col items-end self-end"
                                                  >
                                                    <UserMessageText
                                                      tint={bot.color}
                                                      text={m.text}
                                                    />
                                                  </div>
                                                ))}
                                              {running && bot && (
                                                <BotStatusLine
                                                  bot={bot}
                                                  items={items}
                                                  awaiting={awaiting}
                                                  modelStatus={modelStatus}
                                                />
                                              )}
                                              {running && !bot && (
                                                <div className="inline-flex flex-wrap items-center gap-2.5 type-small text-muted-ink">
                                                  {awaiting ? (
                                                    <>
                                                      <Mascot
                                                        size={24}
                                                        animated={false}
                                                      />
                                                      <span>
                                                        {awaiting === 'answers'
                                                          ? 'Waiting for your answers'
                                                          : 'Waiting for your approval'}
                                                      </span>
                                                    </>
                                                  ) : (
                                                    <WorkingLabel
                                                      startedAt={turnStartedAt}
                                                      status={modelStatus}
                                                      onEdit={
                                                        onEditWorkingWords
                                                      }
                                                    />
                                                  )}
                                                </div>
                                              )}
                                              {footer}
                                              <div ref={setEndRef} />
                                            </div>
                                            <TopicRail
                                              threadId={threadId}
                                              topics={topics}
                                              endEl={endEl}
                                              onJump={jumpToTurn}
                                            />
                                            {/* Zero-height sticky wrapper so showing/hiding the pill never shifts scrollHeight. */}
                                            <div className="pointer-events-none sticky bottom-3 z-20 flex h-0 items-end justify-center overflow-visible">
                                              <button
                                                type="button"
                                                tabIndex={away ? 0 : -1}
                                                aria-hidden={!away}
                                                aria-label={
                                                  running
                                                    ? 'Follow latest'
                                                    : 'Jump to latest'
                                                }
                                                onClick={follow.jumpToEnd}
                                                className={cn(
                                                  'inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-hairline bg-surface/95 px-3 type-caption font-medium text-ink shadow-(--shadow-md) backdrop-blur-xs transition-[opacity,transform,background-color] duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover active:scale-95',
                                                  away
                                                    ? 'pointer-events-auto translate-y-0 opacity-100'
                                                    : 'pointer-events-none translate-y-2 opacity-0',
                                                )}
                                              >
                                                <ArrowDownIcon size={13} />
                                                <span>
                                                  {running
                                                    ? 'Follow latest'
                                                    : 'Jump to latest'}
                                                </span>
                                              </button>
                                            </div>
                                          </div>
                                        </LatestWorkedContext.Provider>
                                      </StreamingContext.Provider>
                                    </JobIndexContext.Provider>
                                  </ThreadIdContext.Provider>
                                </LiveProposals.Provider>
                              </ResolvesContext.Provider>
                            </CommitsContext.Provider>
                          </KeyFixContext.Provider>
                        </CurrentModelContext.Provider>
                      </SwitchModelContext.Provider>
                    </CondenseContext.Provider>
                  </RetryContext.Provider>
                </ContinueStoppedContext.Provider>
              </ResumeContext.Provider>
            </ExpandedContext.Provider>
          </BotPeersContext.Provider>
        </BotAvatarContext.Provider>
      </BotColorContext.Provider>
    </InBotContext.Provider>
  );
}

/** Overscan margin (px) above and below the scroll viewport for keeping offscreen turns mounted. */
const TURN_OVERSCAN_PX = 1800;

type TurnVisibilityCallback = (visible: boolean, el: HTMLElement) => void;
type ObserveTurn = (el: HTMLElement, cb: TurnVisibilityCallback) => () => void;

/**
 * Shares a single IntersectionObserver across all rendered turns so turns far outside the viewport unmount their
 * inner DOM while preserving their measured height.
 */
function useTurnObserver(
  follow: FollowEnd,
  threadId: string | null,
): ObserveTurn {
  const callbacks = useRef(new Map<HTMLElement, TurnVisibilityCallback>());
  const observerRef = useRef<IntersectionObserver | null>(null);

  useEffect(() => {
    const scroller = follow.scroller();
    if (!scroller || typeof IntersectionObserver === 'undefined') return;
    const root = scroller === document.scrollingElement ? null : scroller;

    const observer = new IntersectionObserver(
      entries => {
        // Ignore callbacks when the scroll container is hidden (e.g. an inactive tab with display:none).
        if (scroller.clientHeight === 0) return;

        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          callbacks.current.get(el)?.(entry.isIntersecting, el);
        }
      },
      {
        root,
        rootMargin: `${TURN_OVERSCAN_PX}px 0px ${TURN_OVERSCAN_PX}px 0px`,
      },
    );

    observerRef.current = observer;

    for (const el of callbacks.current.keys()) {
      observer.observe(el);
    }

    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, [follow, threadId]);

  return useCallback((el: HTMLElement, cb: TurnVisibilityCallback) => {
    callbacks.current.set(el, cb);
    observerRef.current?.observe(el);

    return () => {
      callbacks.current.delete(el);
      observerRef.current?.unobserve(el);
    };
  }, []);
}

function sameArray<T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;

  return true;
}

function sameElement(a: ReactNode, b: ReactNode): boolean {
  if (a === b) return true;
  if (!isValidElement(a) || !isValidElement(b)) return false;
  if (a.type !== b.type || a.key !== b.key) return false;
  const pa = a.props as Record<string, unknown>;
  const pb = b.props as Record<string, unknown>;
  const ka = Object.keys(pa);
  const kb = Object.keys(pb);
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (pa[k] !== pb[k]) return false;

  return true;
}

function sameSegment(a: Segment, b: Segment): boolean {
  return (
    a === b ||
    (a.key === b.key &&
      a.fork === b.fork &&
      a.at === b.at &&
      a.recalled === b.recalled &&
      sameArray(a.memory, b.memory) &&
      sameGrouped(a.items, b.items))
  );
}

interface TurnRowProps {
  seg: Segment;
  turnIndex: number;
  isLatest: boolean;
  hasLastWorked: boolean;
  threadId: string | null;
  learned?: MemoryLearned[];
  isBot: boolean;
  botAvatar?: ReactNode;
  pricing: ModelPricing | null;
  onShowCost?: (turnsAfter: number) => void;
  onAnswer: Answer;
  onFork?: (turns: number) => void;
  onRewind?: (turns: number, text: string) => void;
  onRetryMemory?: () => void;
  observeTurn: ObserveTurn;
}

const TurnRow = memo(
  TurnRowBody,
  (a: TurnRowProps, b: TurnRowProps) =>
    a.turnIndex === b.turnIndex &&
    a.isLatest === b.isLatest &&
    a.hasLastWorked === b.hasLastWorked &&
    a.threadId === b.threadId &&
    a.isBot === b.isBot &&
    sameElement(a.botAvatar, b.botAvatar) &&
    a.pricing === b.pricing &&
    a.onShowCost === b.onShowCost &&
    a.onAnswer === b.onAnswer &&
    a.onFork === b.onFork &&
    a.onRewind === b.onRewind &&
    a.onRetryMemory === b.onRetryMemory &&
    a.observeTurn === b.observeTurn &&
    sameArray(a.learned, b.learned) &&
    sameSegment(a.seg, b.seg),
);

function TurnRowBody({
  seg,
  turnIndex,
  isLatest,
  hasLastWorked,
  threadId,
  learned,
  isBot,
  botAvatar,
  pricing,
  onShowCost,
  onAnswer,
  onFork,
  onRewind,
  onRetryMemory,
  observeTurn,
}: TurnRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const [unmountedHeight, setUnmountedHeight] = useState<number | null>(null);
  const keepMounted = isLatest || hasLastWorked;
  // Memory the turn proposed for its named project: cards after its last words, which don't hold the turn.
  const proposed = useMemo(() => memoryProposalsIn(seg.items), [seg.items]);
  // What it saved there without asking: one line, not a card.
  const saved = useMemo(() => projectMemorySaves(learned), [learned]);
  const collapsed = !keepMounted && unmountedHeight !== null;

  useEffect(() => {
    const el = rowRef.current;

    if (!el || keepMounted) {
      setUnmountedHeight(null);

      return;
    }

    return observeTurn(el, (visible, target) => {
      if (visible) {
        setUnmountedHeight(null);
      } else {
        const h = target.getBoundingClientRect().height;
        if (h > 0) setUnmountedHeight(prev => prev ?? h);
      }
    });
  }, [keepMounted, observeTurn]);

  if (collapsed) {
    return (
      <div
        ref={rowRef}
        data-turn={turnIndex}
        data-turn-key={seg.key}
        className="group/turn flex flex-col gap-3"
        style={{height: unmountedHeight}}
      />
    );
  }

  // Memory marks sit beside the turn's cost; a plain reply has no work block, so its footer shows them.
  const workedId = seg.items.findLast(item => item.kind === 'worked')?.id;

  const marks: Marks = {
    threadId,
    recalled: seg.recalled,
    learned,
  };

  // A bot's folded work: its "Show work" sits on the footer's line, not a row of its own.
  const botWorked = seg.items.find(
    (x): x is Extract<Grouped, {kind: 'worked'}> =>
      x.kind === 'worked' && Boolean(x.bot),
  );

  const footerMarks =
    (workedId === undefined || botWorked !== undefined) &&
    (seg.recalled || learned !== undefined);

  const memory = memorySummary(seg.memory);

  // While a turn is running (no fork-point yet), fold its context-refresh note
  // into its last activity row instead of adding a standalone footer row.
  const activityId =
    !seg.fork &&
    memory &&
    memory.resumes.length > 0 &&
    memory.pending?.phase !== 'failed'
      ? seg.items.findLast(x => x.kind === 'activity')?.id
      : undefined;

  const footerMemory = activityId ? null : memory;

  // The last visible reply (possibly partial after Stop), never text folded into the work block.
  const reply = seg.fork
    ? seg.items.findLast(item => item.kind === 'assistant')?.text
    : undefined;

  const footer = ((seg.fork && (reply || onFork || seg.at !== undefined)) ||
    footerMemory ||
    footerMarks) && (
    <TurnFooter
      inline={botWorked !== undefined}
      reply={reply}
      at={seg.fork ? seg.at : undefined}
      memory={footerMemory}
      marks={footerMarks ? marks : undefined}
      onFork={onFork && seg.fork ? () => onFork(seg.fork as number) : undefined}
      onRetryMemory={onRetryMemory}
    />
  );

  return (
    <div
      ref={rowRef}
      data-turn={turnIndex}
      data-turn-key={seg.key}
      className="group/turn flex flex-col gap-3"
    >
      {seg.items.map((item, k) =>
        // A bot's bubbles, the cards it shows and its lines about asking other bots have
        // its icon on their left, so they line up as its words; once for several bubbles
        // in a row.
        isBot &&
        (item.kind === 'assistant' ||
          item.kind === 'asked-bot' ||
          item.kind === 'preview' ||
          item.kind === 'proposal' ||
          item.kind === 'question') ? (
          <div
            key={item.id}
            data-bot-reply={item.kind === 'assistant' ? '' : undefined}
            className={cn(
              BOT_ROW,
              (item.kind === 'preview' ||
                item.kind === 'proposal' ||
                item.kind === 'question') &&
                'w-full',
            )}
          >
            <span
              className={cn(
                'flex size-[22px] shrink-0',
                item.kind !== 'asked-bot' && 'mt-2.5',
                item.kind === 'assistant' &&
                  seg.items[k - 1]?.kind === 'assistant' &&
                  'invisible',
              )}
            >
              {botAvatar}
            </span>
            {item.kind === 'preview' ||
            item.kind === 'proposal' ||
            item.kind === 'question' ? (
              <div className="min-w-0 flex-1">
                <GroupedItem
                  item={item}
                  pricing={pricing}
                  onShowCost={onShowCost}
                  onAnswer={onAnswer}
                />
              </div>
            ) : (
              <GroupedItem
                item={item}
                pricing={pricing}
                onShowCost={onShowCost}
                onAnswer={onAnswer}
              />
            )}
          </div>
        ) : item === botWorked ? (
          <BotWork
            key={item.id}
            item={botWorked}
            pricing={pricing}
            onShowCost={onShowCost}
            onAnswer={onAnswer}
            footer={footer || null}
          />
        ) : (
          <GroupedItem
            key={item.id}
            item={item}
            pricing={pricing}
            onShowCost={onShowCost}
            onAnswer={onAnswer}
            onRewind={onRewind}
            rewindTurn={seg.fork !== undefined ? seg.fork - 1 : undefined}
            marks={item.id === workedId ? marks : undefined}
            activityMemory={
              item.id === activityId ? (memory ?? undefined) : undefined
            }
          />
        ),
      )}
      {proposed.map(id => (
        <ProjectMemoryCard key={id} proposalId={id} />
      ))}
      {saved.map(s => (
        <ProjectMemorySaved key={memoryScopeKey(s.scope)} {...s} />
      ))}
      {!botWorked &&
        footer &&
        // A bot's tucks into the space before the next message, as its "Show work" does.
        (isBot ? <div className="-mb-2">{footer}</div> : footer)}
    </div>
  );
}

/**
 * When a turn ends while the user is scrolled up reading it, opens its new "Worked for…" block, so what they were
 * reading doesn't fold away, and keeps it at the same place on screen. Runs before paint, so the closed fold never shows.
 */
function useKeepReading(
  end: React.RefObject<HTMLElement | null>,
  follow: FollowEnd,
  expanded: Expanded,
  threadId: string | null,
  lastWorked: string | undefined,
  setAnchor: (place: Place | null) => void,
): void {
  const seen = useRef({threadId, lastWorked});
  useLayoutEffect(() => {
    const prev = seen.current;
    seen.current = {threadId, lastWorked};
    // Only a turn folding in this thread while it's shown; not opening a thread, or loading it.
    if (
      prev.threadId !== threadId ||
      !lastWorked ||
      lastWorked === prev.lastWorked ||
      follow.following() ||
      expanded.worked.has(lastWorked)
    )
      return;

    const block = end.current?.parentElement?.querySelector<HTMLDetailsElement>(
      `[data-worked="${CSS.escape(lastWorked)}"]`,
    );

    if (!block) return;

    setWorked(expanded, lastWorked, true);
    // Already open when something inside was.
    block.open = true;
    // The work now sits below the block's summary, where it started before. If the reader was inside it, move them
    // down by as much, so the same lines stay in view.
    const scroller = follow.scroller();
    const first = block.querySelector(':scope > div')?.firstElementChild;
    if (!scroller || !first) return;
    const top = block.getBoundingClientRect().top;

    if (top < scroller.getBoundingClientRect().top) {
      scroller.scrollTop += first.getBoundingClientRect().top - top;
      follow.sync();
      setAnchor(firstVisibleTurn(end.current, scroller));
    }
  }, [end, follow, expanded, threadId, lastWorked, setAnchor]);
}

/** One turn of the transcript, ending at its fork point, so hovering anywhere in it reveals the fork button. */
interface Segment {
  key: string;
  items: Exclude<Grouped, {kind: 'fork-point'}>[];
  fork?: number;
  /** When the turn finished, if known. */
  at?: number;
  /** Memory changes during or right after the turn, shown in its footer on hover rather than as rows. */
  memory: MemoryItem[];
  /** Long-term memory entries brought up for the agent during the turn. */
  recalled?: RecalledEntry[];
}

interface SegmentCache {
  prefix: Grouped[];
  segments: Segment[];
  open: boolean;
}

function appendSegments(
  grouped: readonly Grouped[],
  from: number,
  segments: Segment[],
  initialCurrent: Segment | null,
): Segment | null {
  let current = initialCurrent;

  for (let i = from; i < grouped.length; i++) {
    const item = grouped[i]!;

    if (item.kind === 'memory') {
      // Memory saved after a turn ended belongs to that turn's footer.
      const owner = current ?? segments.at(-1);

      if (owner) {
        owner.memory.push(item as MemoryItem);
        continue;
      }
    }

    if (item.kind === 'fork-point') {
      if (current) {
        current.fork = item.turns;
        current.at = item.at;
        current.recalled = item.recalled;
      }

      current = null;
      continue;
    }

    if (!current) {
      current = {key: item.id, items: [], memory: []};
      segments.push(current);
    }

    const prev = current.items.at(-1);

    if (item.kind === 'activity' && prev?.kind === 'activity') {
      current.items[current.items.length - 1] = {
        ...prev,
        items: [...prev.items, ...item.items],
      };
    } else {
      current.items.push(item);
    }
  }

  return current;
}

function segmentsOf(grouped: readonly Grouped[]): Segment[] {
  const segments: Segment[] = [];
  appendSegments(grouped, 0, segments, null);

  return segments;
}

/**
 * Like `segmentsOf`, but reuses the segments of the unchanged prefix from `groupItemsCached` so streaming a reply
 * only segments the active turn instead of rescanning every earlier turn on each frame.
 */
function segmentsOfCached(
  grouped: Grouped[],
  cache: {current: SegmentCache | null},
): Segment[] {
  const prefix = groupedPrefixOf(grouped);

  if (!prefix || prefix.length === 0 || prefix.length > grouped.length) {
    cache.current = null;

    return segmentsOf(grouped);
  }

  if (cache.current?.prefix !== prefix) {
    const segments: Segment[] = [];
    const current = appendSegments(prefix, 0, segments, null);
    cache.current = {prefix, segments, open: current !== null};
  }

  const cached = cache.current;

  if (cached.open) return segmentsOf(grouped);

  const out = cached.segments.slice();

  // Clone the last prefix segment only if a leading memory item in the tail will attach to its footer.
  if (grouped[prefix.length]?.kind === 'memory' && out.length > 0) {
    const last = out[out.length - 1]!;
    out[out.length - 1] = {...last, memory: [...last.memory]};
  }

  appendSegments(grouped, prefix.length, out, null);

  return out;
}

/** How many turns render at first, and how many more each time the reader scrolls to the top. */
const TURNS_SHOWN = 20;

/** How many turns a thread opens with, painted first; the rest of `TURNS_SHOWN` follow once the main thread is idle. */
const FIRST_TURNS = 3;

/** Extra turns rendered above a restored scroll place so the top sentinel isn't immediately in view. */

/** The longest the rest of the first page waits for an idle moment. */
const FILL_WAIT_MS = 1000;

/** A stable function that calls the latest `fn`, or undefined when there is none. */
function useLatest<A extends unknown[], R>(
  fn: ((...args: A) => R) | undefined,
): ((...args: A) => R) | undefined {
  const ref = useRef(fn);
  useLayoutEffect(() => {
    ref.current = fn;
  });

  const stable = useCallback(
    (...args: A) => (ref.current as (...args: A) => R)(...args),
    [],
  );

  return fn ? stable : undefined;
}

/**
 * Whether two grouped items would render the same. Groups are rebuilt on every change, but the items inside them keep
 * their identity until they change, so compare groups by their contents and everything else by reference.
 */
function sameGrouped(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => sameGrouped(x, b[i]));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const kind = (a as {kind?: unknown}).kind;
  if (!GROUP_KINDS.has(kind as string) || kind !== (b as {kind?: unknown}).kind)
    return false;
  const ka = Object.keys(a);

  return (
    ka.length === Object.keys(b).length &&
    ka.every(k =>
      sameGrouped(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
      ),
    )
  );
}

const GROUP_KINDS = new Set([
  'worked',
  'activity',
  'agents',
  'threads',
  'proposal',
  'question',
  'preview',
]);

/**
 * Reads commit outcomes itself, so only commit cards re-render when they change. Reading the context in every
 * transcript item would re-render them all on each streamed token, defeating their memo.
 */
function CommitRequest({
  id,
  ...rest
}: {id: string} & Pick<
  React.ComponentProps<typeof CommitRequestCard>,
  'paths' | 'push'
>) {
  const commits = useContext(CommitsContext);

  return (
    <CommitRequestCard
      {...rest}
      outcome={commits.outcomes.get(id)}
      running={commits.running}
    />
  );
}

/** Reads conflict-resolution outcomes itself, so only resolve cards re-render when they change. */
function ResolveRequest({
  id,
  ...rest
}: {id: string} & Pick<
  React.ComponentProps<typeof ResolveRequestCard>,
  'paths' | 'operation'
>) {
  const resolves = useContext(ResolvesContext);

  return (
    <ResolveRequestCard
      {...rest}
      outcome={resolves.outcomes.get(id)}
      running={resolves.running}
    />
  );
}

/**
 * A user's message, which can't be edited while a turn runs. It reads that itself, like the commit card: read in every
 * transcript item, each turn's start and end would re-render them all.
 */
function UserMessage(
  props: Omit<React.ComponentProps<typeof EditableUserMessage>, 'disabled'>,
) {
  const {running} = useContext(CommitsContext);

  return <EditableUserMessage {...props} disabled={running} />;
}

/** A reply; while it's the one streaming, a code block it ends in is left unhighlighted until it closes. */
function AssistantText({id, text}: {id: string; text: string}) {
  const streaming = useContext(StreamingContext) === id;

  return <Markdown text={text} streaming={streaming} />;
}

/** What long-term memory gave a turn and took from it. */
interface Marks {
  threadId: string | null;
  recalled?: RecalledEntry[];
  learned?: MemoryLearned[];
}

interface GroupedItemProps {
  item: Grouped;
  pricing: ModelPricing | null;
  onShowCost?: (turnsAfter: number) => void;
  onAnswer: Answer;
  onRewind?: (turns: number, text: string) => void;
  rewindTurn?: number;
  /** For a turn's work block, shown beside its cost. */
  marks?: Marks;
  /** For the latest activity row of an in-progress turn, folded into its summary line. */
  activityMemory?: NonNullable<ReturnType<typeof memorySummary>>;
}

const sameMarks = (a?: Marks, b?: Marks) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.threadId === b.threadId &&
    a.recalled === b.recalled &&
    a.learned === b.learned);

const sameActivityMemory = (
  a?: NonNullable<ReturnType<typeof memorySummary>>,
  b?: NonNullable<ReturnType<typeof memorySummary>>,
) =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.resumes.length === b.resumes.length &&
    a.saves === b.saves &&
    a.observing === b.observing &&
    a.memoryNow === b.memoryNow);

const GroupedItem = memo(
  GroupedItemBody,
  (a: GroupedItemProps, b: GroupedItemProps) =>
    a.pricing === b.pricing &&
    a.onShowCost === b.onShowCost &&
    a.onAnswer === b.onAnswer &&
    a.onRewind === b.onRewind &&
    a.rewindTurn === b.rewindTurn &&
    sameMarks(a.marks, b.marks) &&
    sameActivityMemory(a.activityMemory, b.activityMemory) &&
    sameGrouped(a.item, b.item),
);

function GroupedItemBody({
  item,
  pricing,
  onShowCost,
  onAnswer,
  onRewind,
  rewindTurn,
  marks,
  activityMemory,
}: GroupedItemProps) {
  const inBot = useContext(InBotContext);
  const {color: botColor, name: botName} = useContext(BotColorContext);
  const botAvatar = useContext(BotAvatarContext);

  switch (item.kind) {
    case 'worked':
      return (
        <WorkedGroup
          item={item}
          pricing={pricing}
          onShowCost={onShowCost}
          onAnswer={onAnswer}
          marks={marks}
        />
      );
    case 'activity':
      return (
        <ActivityGroup
          items={item.items}
          tail={
            activityMemory && <MemoryChip summary={activityMemory} inActivity />
          }
        />
      );
    case 'agents':
      return <AgentsCard calls={item.calls} pricing={pricing} />;
    case 'asked-bot':
      return (
        <AskedBotRow
          call={item.call}
          answered={item.answered}
          reply={item.reply}
        />
      );

    case 'user': {
      if (item.intent?.kind === 'resume') {
        // Continuing a stopped turn reads as one reply, with only a faint divider where it resumed.
        if (item.intent.after === 'stopped')
          return (
            <div className="flex items-center gap-2 type-caption text-muted-soft">
              <span className="h-px flex-1 border-t border-dashed border-hairline" />
              Resumed
              <span className="h-px flex-1 border-t border-dashed border-hairline" />
            </div>
          );
        // After an interruption or a failure the card above already says it continued.
        if (item.intent.after !== 'context-full') return null;

        return (
          <div className="flex items-center gap-1.5 self-end px-1.5 py-[3px] type-small text-muted-soft">
            Continued where it stopped
          </div>
        );
      }

      // A routine sent it (a bot's, or the thread's own schedule), not the user: a quiet line saying what it asked, not a
      // bubble from them. A thread's one-off reads as a reminder.
      if (item.intent?.kind === 'routine')
        return (
          <div className="my-1 flex items-center gap-2 type-small text-muted-soft">
            <CalendarClockIcon size={13} className="shrink-0" />
            <span className="min-w-0 truncate" title={item.text}>
              {item.intent.reminder ? 'Reminder' : 'Routine'} ·{' '}
              {item.text.split('\n')[0]}
            </span>
            <span className="h-px flex-1 border-t border-hairline" />
          </div>
        );

      // A trigger sent it, when something happened: the same quiet line, saying what happened rather than its ask.
      if (item.intent?.kind === 'trigger')
        return (
          <div className="my-1 flex items-center gap-2 type-small text-muted-soft">
            <ZapIcon size={13} className="shrink-0" />
            <span className="min-w-0 truncate" title={item.text}>
              Trigger · {item.intent.summary}
            </span>
            <span className="h-px flex-1 border-t border-hairline" />
          </div>
        );

      // The workspace board moved this thread to a new stage (or sent it back): show a stage milestone
      // instead of a right-aligned user bubble with raw "[Board: …]" plumbing.
      const boardStage =
        item.intent?.kind === 'board' ||
        (item.intent === undefined && item.attachments.length === 0)
          ? parseBoardStageMessage(item.text, item.intent)
          : null;

      if (boardStage) {
        if (boardStage.userPrompt) {
          return (
            <div className="flex flex-col">
              <div
                className="my-2 flex max-w-[80%] flex-col items-end gap-2 self-end"
                data-user-bubble
                data-quote="message"
                data-quote-item={item.id}
              >
                <UserMessageText tint={botColor} text={boardStage.userPrompt} />
              </div>
              <BoardStageMessage info={boardStage} />
            </div>
          );
        }

        return <BoardStageMessage info={boardStage} />;
      }

      // Another bot handed this over: whose request it is, then what they asked, rather than a bubble from the user.
      // Or another bot answered what this one asked it: the same line, saying whose answer it is. A thread a bot
      // started reads the same, from the bot; and its answer, back in the bot's conversation, opens the thread.
      // In a bot's conversation another bot speaks as a teammate: its face, its name, its words.
      if (
        inBot &&
        (item.intent?.kind === 'bot' || item.intent?.kind === 'bot-reply')
      )
        return (
          <div
            className="contents"
            data-quote="bot"
            data-quote-from={item.intent.fromName}
            data-quote-item={item.id}
          >
            <PeerMessage
              avatar={botAvatar}
              id={item.intent.fromId}
              name={item.intent.fromName}
              kind={
                item.intent.kind === 'bot'
                  ? 'asked'
                  : item.intent.failed
                    ? 'failed'
                    : 'replied'
              }
              text={stripHandoff(item.text)}
            />
          </div>
        );

      // A thread a bot handed work to came back: a card like the one for starting it, the report under its row.
      if (item.intent?.kind === 'task-reply')
        return (
          <ThreadReportCard
            avatar={inBot ? botAvatar : undefined}
            threadId={item.intent.threadId}
            title={item.intent.title}
            failed={item.intent.failed}
            text={stripHandoff(item.text)}
          />
        );

      // Another of the user's threads started or messaged this one: show who sent it and a way back.
      if (item.intent?.kind === 'thread')
        return item.intent.started ? (
          <ThreadStartedCard
            threadId={item.intent.threadId}
            title={item.intent.title}
            text={item.text}
            itemId={item.id}
          />
        ) : (
          <ThreadMessage
            threadId={item.intent.threadId}
            title={item.intent.title}
            text={stripHandoff(item.text)}
          />
        );

      if (item.intent?.kind === 'task' && !inBot) {
        return (
          <BotThreadMessage
            fromId={item.intent.fromId}
            fromName={item.intent.fromName}
            text={item.text}
            itemId={item.id}
          />
        );
      }

      if (
        item.intent?.kind === 'bot' ||
        item.intent?.kind === 'bot-reply' ||
        item.intent?.kind === 'task'
      ) {
        const intent = item.intent;

        return (
          <div
            className={cn('flex flex-col gap-1.5', !inBot && 'my-1')}
            data-quote="bot"
            data-quote-from={intent.fromName}
            data-quote-item={item.id}
          >
            <div
              className={cn(
                'flex items-center gap-2 type-small text-muted-soft',
                inBot && 'pl-1',
              )}
            >
              <BotIcon size={13} className="shrink-0" />
              <span className="min-w-0 truncate">
                {intent.kind === 'bot' ? (
                  <>
                    From <BotName id={intent.fromId} name={intent.fromName} />
                  </>
                ) : intent.kind === 'task' ? (
                  `From ${intent.fromName}`
                ) : intent.failed ? (
                  <>
                    <BotName id={intent.fromId} name={intent.fromName} />{' '}
                    couldn't finish
                  </>
                ) : (
                  <>
                    Answer from{' '}
                    <BotName id={intent.fromId} name={intent.fromName} />
                  </>
                )}
              </span>
              {!inBot && (
                <span className="h-px flex-1 border-t border-hairline" />
              )}
            </div>
            {/* The brief a thread got is its whole job, so it shows in full; a handoff or answer is cut short. */}
            <p
              className={cn(
                'whitespace-pre-wrap type-small text-muted-ink',
                intent.kind !== 'task' && 'line-clamp-4',
                // In a bot's conversation it's a message that came in: a quiet outlined bubble, the bot's reply below.
                inBot &&
                  'max-w-[80%] self-start rounded-[20px] rounded-bl-[6px] border border-hairline px-4 py-2.5',
              )}
              title={
                intent.kind === 'task' ? undefined : stripHandoff(item.text)
              }
            >
              {stripHandoff(item.text)}
            </p>
          </div>
        );
      }

      const comments = parseCommentsMessage(item.text);
      const pageComments = comments
        ? null
        : parsePageCommentsMessage(item.text);

      const review =
        comments || pageComments ? null : parseReviewMessage(item.text);

      const gitError =
        comments || pageComments || review
          ? null
          : parseGitErrorFixPrompt(item.text);

      const previewError =
        comments || pageComments || review || gitError
          ? null
          : parsePreviewErrorMessage(item.text);

      const pinnedTask =
        comments || pageComments || review || gitError || previewError
          ? null
          : parsePinnedTaskMessage(item.text);

      const commit = item.intent?.kind === 'commit' ? item.intent : null;
      const resolve = item.intent?.kind === 'resolve' ? item.intent : null;

      return (
        <div
          className="my-2 flex max-w-[80%] flex-col items-end gap-2 self-end"
          data-user-bubble
          data-quote="message"
          data-quote-item={item.id}
        >
          {item.attachments.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2">
              {item.attachments.map(a => (
                <SentAttachment
                  key={a.id}
                  threadId={item.threadId}
                  attachment={a}
                />
              ))}
            </div>
          )}
          {commit ? (
            <CommitRequest
              id={item.id}
              paths={commit.paths}
              push={commit.push}
            />
          ) : resolve ? (
            <ResolveRequest
              id={item.id}
              paths={resolve.paths}
              operation={resolve.operation}
            />
          ) : comments ? (
            <CommentsMessageCard
              message={comments}
              text={item.text}
              replyLabel={botName ? `${botName}’s reply` : undefined}
            />
          ) : pageComments ? (
            <PageCommentsRequestCard message={pageComments} text={item.text} />
          ) : review ? (
            <ReviewMessageCard review={review} />
          ) : gitError ? (
            <GitErrorRequestCard error={gitError} />
          ) : previewError ? (
            <PreviewErrorRequestCard message={previewError} />
          ) : pinnedTask ? (
            <>
              <SentTaskPinCard task={pinnedTask} />
              {pinnedTask.instructions && (
                <UserMessage
                  tint={botColor}
                  text={pinnedTask.instructions}
                  onRewind={
                    onRewind &&
                    rewindTurn !== undefined &&
                    !item.steered &&
                    !item.intent
                      ? next =>
                          onRewind(
                            rewindTurn,
                            `${pinnedTask.taskPrefix}\n\nInstructions:\n${next.trim()}`,
                          )
                      : undefined
                  }
                />
              )}
            </>
          ) : (
            item.text && (
              <UserMessage
                tint={botColor}
                text={item.text}
                onRewind={
                  onRewind &&
                  rewindTurn !== undefined &&
                  !item.steered &&
                  !item.intent
                    ? next => onRewind(rewindTurn, next)
                    : undefined
                }
                renderImage={n => {
                  // `[Image n]` counts the attached images only, as the composer numbered them.
                  const image = item.attachments.filter(a =>
                    a.mediaType.startsWith('image/'),
                  )[n - 1];

                  return image ? (
                    <SentImageChip
                      threadId={item.threadId}
                      attachment={image}
                      n={n}
                    />
                  ) : null;
                }}
              />
            )
          )}
          {/* In a chat, sending while the other side works is just the next message. */}
          {item.steered && !inBot && (
            <span className="px-1.5 type-caption text-muted-soft">
              Steered while working
            </span>
          )}
          {item.edited && (
            <span className="px-1.5 type-caption text-muted-soft">Edited</span>
          )}
          {item.switchedTo && (
            <span className="px-1.5 type-caption text-muted-soft">
              {item.switchedTo.effort
                ? `${item.switchedTo.model} · ${item.switchedTo.effort}`
                : item.switchedTo.model}
            </span>
          )}
        </div>
      );
    }

    case 'assistant':
      // A bot talks in bubbles, each thing it says one bubble, as in a chat; its icon sits beside them.
      if (inBot)
        return (
          <div
            className="min-w-0 rounded-[20px] rounded-tl-[6px] bg-surface-card px-4 py-2.5 type-body leading-[1.55] wrap-break-word text-ink dark:bg-surface-strong"
            data-quote="reply"
            data-quote-item={item.id}
          >
            <AssistantText id={item.id} text={item.text} />
          </div>
        );

      return (
        // Prose lines stop at 72 characters (WCAG 1.4.8 asks for at most 80); code blocks and tables keep the full width.
        <div
          className="type-body leading-[1.55] wrap-break-word text-prose [&_:is(p,li,blockquote,h1,h2,h3,h4,h5,h6)]:max-w-[72ch] [&_:is(p,blockquote,h1,h2,h3,h4,h5,h6):dir(rtl)]:ml-auto"
          data-quote="reply"
          data-quote-item={item.id}
        >
          <AssistantText id={item.id} text={item.text} />
        </div>
      );
    case 'approval':
      return <ApprovalCard item={item} onAnswer={onAnswer} />;
    case 'approvals':
      return <ApprovalBatchCard items={item.items} onAnswer={onAnswer} />;
    case 'threads':
      return (
        <StartedThreadsCard
          avatar={inBot ? botAvatar : undefined}
          started={item.items.flatMap(i =>
            i.approval.action.kind === 'app' &&
            i.approval.action.proposal.domain === 'thread'
              ? [
                  {
                    proposal: i.approval.action.proposal,
                    starting: i.call?.status === 'running',
                  },
                ]
              : [],
          )}
        />
      );
    case 'proposal':
      return (
        <ProposalCard
          item={item.approval}
          call={item.call}
          onAnswer={onAnswer}
        />
      );
    case 'question':
      return <QuestionCard item={item.approval} onAnswer={onAnswer} />;
    case 'preview':
      if (item.call.tool === SHOW_VIEW)
        return <ViewCard callId={item.call.id} input={item.call.input} />;

      return <ArtifactCard callId={item.call.id} />;
    case 'memory':
      return <MemoryDivider item={item} />;
    case 'notice':
      if (item.resumable || item.resumed)
        return <ResumeNotice resumed={!!item.resumed} />;
      if (item.authFailed)
        return (
          <KeyErrorCard
            text={item.text}
            offer={item.authFailed.offer}
            resolved={item.authFailed.resolved}
          />
        );
      if (item.turnFailed)
        return (
          <FailedNotice
            text={item.text}
            offer={item.turnFailed.offer}
            resumed={!!item.turnFailed.resumed}
          />
        );
      if (item.contextFull)
        return (
          <ContextFullNotice text={item.text} offer={item.contextFull.offer} />
        );
      if (item.safety)
        return (
          <SafetyNotice
            kind={item.safety.kind}
            text={item.text}
            offer={Boolean(item.safety.offer)}
            resumed={Boolean(item.safety.resumed)}
            modelId={item.safety.modelId}
          />
        );
      if (item.mcpUpdate)
        return <McpUpdate update={item.mcpUpdate} text={item.text} />;

      if (item.tone === 'info') {
        const row = (
          <div className="flex w-fit items-center gap-1.5 px-1.5 py-[3px] type-small text-muted-soft">
            <span className="flex size-3 shrink-0 items-center justify-center">
              <SquareIcon size={8} className="fill-current opacity-70" />
            </span>
            {item.text}
          </div>
        );

        if (item.text !== 'Stopped.' && !item.paused) return row;

        return <StoppedNotice id={item.id} row={row} paused={!!item.paused} />;
      }

      return (
        <TranscriptNotice status="error" title="Something went wrong">
          {item.text}
          {item.sandboxFailed && <CloudSettingsLink />}
        </TranscriptNotice>
      );
    default:
      return null;
  }
}

/** The id of the latest "Stopped." marker, unless the user has sent anything since; other trailing items don't count. */
/** `value`, or the one given before when `equal` finds them the same, so what depends on it doesn't change. */
function useStable<T>(value: T, equal: (a: T, b: T) => boolean): T {
  const [kept, setKept] = useState(value);

  if (kept !== value && !equal(kept, value)) {
    setKept(value);

    return value;
  }

  return kept;
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;

  return true;
}

/** Whether two maps hold the same keys with shallowly equal values. */
function sameMap<K, V extends object>(
  a: ReadonlyMap<K, V>,
  b: ReadonlyMap<K, V>,
): boolean {
  if (a.size !== b.size) return false;

  for (const [k, x] of a) {
    const y = b.get(k);
    if (!y) return false;
    const xs = Object.entries(x);
    if (xs.length !== Object.keys(y).length) return false;
    for (const [key, v] of xs)
      if ((y as Record<string, unknown>)[key] !== v) return false;
  }

  return true;
}

function lastStopId(items: Item[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item) continue;
    if (item.kind === 'user' || item.kind === 'assistant') return undefined;
    if (item.kind === 'notice' && (item.text === 'Stopped.' || item.paused))
      return item.id;
  }

  return undefined;
}

/** The muted "Stopped." or paused marker, with a Continue button while it's the last thing in the thread. */
function StoppedNotice({
  id,
  row,
  paused,
}: {
  id: string;
  row: React.ReactElement;
  paused: boolean;
}) {
  const stopped = useContext(ContinueStoppedContext);
  const canContinue = stopped && stopped.lastId === id;

  return (
    <div className="flex items-center gap-2">
      <Tooltip>
        <TooltipTrigger render={row} />
        <TooltipContent>
          {paused
            ? 'The agent paused this response.'
            : 'You stopped this response.'}
        </TooltipContent>
      </Tooltip>
      {canContinue && (
        <Button size="sm" variant="outline" onClick={stopped.onContinue}>
          Continue
        </Button>
      )}
    </div>
  );
}

/** Under a cloud sandbox failure: where its keys are fixed. Absent where settings can't be opened, e.g. in a subagent. */
function CloudSettingsLink() {
  const fix = useContext(KeyFixContext);
  if (!fix) return null;

  return (
    <button
      type="button"
      onClick={fix.openCloudSettings}
      className="mt-1 block cursor-pointer underline underline-offset-4 hover:text-ink"
    >
      Open cloud settings
    </button>
  );
}

/** Who a bot is, for the line saying what it's doing. */
export interface BotLook {
  name: string;
  /** Its icon, at about 20px. */
  avatar: ReactNode;
  /** Its color as hex, which tints the user's bubbles in its conversation. */
  color?: string;
  /** What it's doing, in a few words; absent while those are still being written. */
  status?: string;
  /**
   * Messages the user sent while it works that it hasn't put in the conversation yet: they show as sent at once, as in a
   * chat, and take their place in the conversation when it replies to them or reads them.
   */
  sent?: {id: string; text: string}[];
  /** The user's other bots, so the ones it talks to show by name and open on a click. */
  peers?: readonly BotPeer[];
  delegatedWaiting?: readonly WaitingSource[];
}

/**
 * While a bot works: one line under its icon saying what it's doing, in place of its steps. What it did so far is a
 * hover away, never in the conversation.
 */
function BotStatusLine({
  bot,
  items,
  awaiting,
  modelStatus,
}: {
  bot: BotLook;
  items: Item[];
  awaiting: 'answers' | 'approval' | null;
  modelStatus?: ModelStatus | null;
}) {
  const steps = useMemo(() => botSteps(items), [items]);
  const words = useWorkingWords();
  const reduced = useReducedMotion();
  const text = awaiting
    ? awaiting === 'answers'
      ? 'Waiting for your answers'
      : 'Waiting for your go-ahead'
    : (bot.status ?? (words === 'off' ? null : 'Working on it'));

  return (
    <div
      data-bot-status
      // Its face hangs in the margin where its bubbles' does, and the words start where a bubble's text does.
      className={cn(BOT_ROW, '-mt-1.5 items-center py-1')}
    >
      <span className="flex size-[22px] shrink-0">{bot.avatar}</span>
      {text && (
        <Tooltip>
          <TooltipTrigger render={<span className="cursor-default px-4" />}>
            <span
              className={cn(
                'type-body',
                awaiting || reduced || !isRotatingWords(words)
                  ? 'text-muted-ink'
                  : // Composited opacity pulse instead of non-composited background-position shimmer.
                    'animate-thinking text-muted-ink',
              )}
            >
              {text}
            </span>
          </TooltipTrigger>
          <TooltipContent
            side="bottom"
            align="start"
            className="max-w-80 flex-col items-start gap-1 py-2"
          >
            {steps.length > 0 ? (
              steps.map(s => <span key={s}>{s}</span>)
            ) : (
              <span>Getting started</span>
            )}
          </TooltipContent>
        </Tooltip>
      )}
      {!awaiting && modelStatus && (
        <span className="type-small">
          <ModelStatusNote
            status={modelStatus}
            reduced={reduced || !isRotatingWords(words)}
          />
        </span>
      )}
    </div>
  );
}

function WorkedGroup({
  item,
  pricing,
  onShowCost,
  onAnswer,
  marks,
}: {
  item: Extract<Grouped, {kind: 'worked'}>;
  pricing: ModelPricing | null;
  onShowCost?: (turnsAfter: number) => void;
  onAnswer: Answer;
  marks?: Marks;
}) {
  const cost = item.steps.length > 0 ? totalCost(item.steps, pricing) : null;

  // Folds closed unless the user opened something inside while the turn ran, or chose to open or close it before.
  const expanded = useContext(ExpandedContext);
  const open = workedOpen(expanded, item);
  // A closed fold's work isn't rendered while closed: most never are, and a long thread has hundreds. The
  // latest turn's always is, as the reader may be partway through it when it folds (see `useKeepReading`).
  const latest = useContext(LatestWorkedContext) === item.id;
  const [renderBody, setRenderBody] = useState(open);

  return (
    <details
      data-worked={item.id}
      className="group/worked border-b border-hairline pb-2"
      open={open}
      onToggle={e => {
        // React also runs this for every <details> nested inside.
        if (e.target !== e.currentTarget) return;
        const next = e.currentTarget.open;
        setWorked(expanded, item.id, next);
        setRenderBody(next);
      }}
    >
      <summary
        // Rendered before the fold opens, so it never opens empty for a frame.
        onClick={e => {
          const details = e.currentTarget
            .parentElement as HTMLDetailsElement | null;

          if (details && !details.open) setRenderBody(true);
        }}
        className="flex cursor-pointer list-none items-center gap-1.5 px-1.5 py-[3px] type-small text-muted-soft transition-[color] duration-(--duration-fast) ease-(--ease-out) hover:text-ink [&::-webkit-details-marker]:hidden"
      >
        {item.durationMs === undefined
          ? 'Worked'
          : `Worked for ${formatDuration(item.durationMs)}`}
        <ChevronRightIcon
          size={12}
          className="shrink-0 transition-transform duration-(--duration-fast) ease-(--ease-out) group-open/worked:rotate-90"
        />
        <span className="ml-auto flex items-center gap-2">
          {marks && <MemoryMarks {...marks} />}
          {cost !== null && (
            <CostTag
              usd={cost}
              subscription={hasSubscriptionCost(item.steps)}
              className="dark:opacity-70"
              onClick={onShowCost && (() => onShowCost(item.turnsAfter))}
            >
              {costLabel(item.steps, 'Cost of this message')}
            </CostTag>
          )}
        </span>
      </summary>
      {(renderBody || open || latest) && (
        <div className="mt-2 flex flex-col gap-3">
          {item.items.map(child => (
            <GroupedItem
              key={child.id}
              item={child}
              pricing={pricing}
              onShowCost={onShowCost}
              onAnswer={onAnswer}
            />
          ))}
        </div>
      )}
    </details>
  );
}

/**
 * A bot's finished work, under its answer: "Show work" appears on hovering the turn, and opens what it did, how long
 * it took and what it cost.
 */
function BotWork({
  item,
  pricing,
  onShowCost,
  onAnswer,
  footer,
}: {
  item: Extract<Grouped, {kind: 'worked'}>;
  pricing: ModelPricing | null;
  onShowCost?: (turnsAfter: number) => void;
  onAnswer: Answer;
  /** The turn's time and fork button, on the same line as "Show work". */
  footer: ReactNode;
}) {
  const cost = item.steps.length > 0 ? totalCost(item.steps, pricing) : null;
  const expanded = useContext(ExpandedContext);
  const [open, setOpen] = useState(() => workedOpen(expanded, item));

  return (
    // Closed, its line tucks into the space before the next message, so the chat keeps a chat's spacing.
    <div
      data-worked={item.id}
      className={cn('flex flex-col', !open && '-mb-2')}
    >
      <div className="flex min-h-5 items-center gap-3 px-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setWorked(expanded, item.id, !open);
            setOpen(!open);
          }}
          className={cn(
            'cursor-pointer type-caption text-muted-soft transition-opacity duration-(--duration-fast) hover:text-ink focus-visible:opacity-100',
            !open &&
              'opacity-0 group-hover/turn:opacity-100 [@media(hover:none)]:opacity-100',
          )}
        >
          {open ? 'Hide work' : 'Show work'}
        </button>
        {open && (
          <span className="flex items-center gap-2 type-caption text-muted-soft">
            {item.durationMs !== undefined && formatDuration(item.durationMs)}
            {cost !== null && (
              <CostTag
                usd={cost}
                subscription={hasSubscriptionCost(item.steps)}
                className="dark:opacity-70"
                onClick={onShowCost && (() => onShowCost(item.turnsAfter))}
              >
                {costLabel(item.steps, 'Cost of this message')}
              </CostTag>
            )}
          </span>
        )}
        {footer}
      </div>
      {open && (
        <div className="mt-1 ml-1.5 flex flex-col gap-3 border-l border-hairline py-1 pl-3">
          {item.items.map(child => (
            <GroupedItem
              key={child.id}
              item={child}
              pricing={pricing}
              onShowCost={onShowCost}
              onAnswer={onAnswer}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * An interrupted turn: what was kept, with Continue beside it. Once continued, it shows the resolved state with no
 * button.
 */
function ResumeNotice({resumed}: {resumed: boolean}) {
  const context = useContext(ResumeContext);
  const onResume = resumed ? undefined : context;

  return (
    <TranscriptNotice
      status={resumed ? 'done' : 'error'}
      title={resumed ? 'Turn resumed' : 'Turn interrupted'}
      pill={resumed ? 'Continued' : undefined}
      action={onResume && {label: 'Continue', onClick: onResume}}
    >
      {resumed
        ? 'Boxy closed mid-turn. The agent continued from the last finished step.'
        : `Boxy closed mid-turn. Work up to the last finished step is saved${onResume ? ', and Continue picks up from there.' : '.'}`}
    </TranscriptNotice>
  );
}

/**
 * A turn that failed in the model call (a dropped stream, a provider error): the provider's reason with Continue beside
 * it. Once continued it stays a failure, since the attempt it describes did fail, and only the pill says it was
 * continued: a check mark there would read a 503 as a success.
 */
function FailedNotice({
  text,
  offer,
  resumed,
}: {
  text: string;
  offer: boolean;
  resumed: boolean;
}) {
  const context = useContext(RetryContext);
  const onRetry = offer ? context : undefined;

  return (
    <TranscriptNotice
      status={resumed ? 'done' : 'error'}
      title="Turn failed"
      icon={<CircleAlertIcon />}
      pill={resumed ? 'Continued' : undefined}
      action={onRetry && {label: 'Continue', onClick: onRetry}}
    >
      {text}
      {onRetry &&
        ' Work up to the last finished step is saved, and Continue picks up from there.'}
    </TranscriptNotice>
  );
}

/** The provider applied a safety safeguard (block, silent reroute, or model hold-back). */
function SafetyNotice({
  kind,
  text,
  offer,
  resumed,
  modelId,
}: {
  kind: 'blocked' | 'rerouted' | 'held-back';
  text: string;
  offer: boolean;
  resumed: boolean;
  modelId?: string;
}) {
  const onSwitchModel = useContext(SwitchModelContext);
  const onRetry = useContext(RetryContext);
  const currentModel = useContext(CurrentModelContext);

  const [fallbackModelId, setFallbackModelId] = useState(
    () => modelId ?? currentModel?.id,
  );

  const candidateModelId = modelId ?? currentModel?.id;

  if (fallbackModelId === undefined && candidateModelId !== undefined) {
    setFallbackModelId(candidateModelId);
  }

  const baselineModelId = modelId ?? fallbackModelId;
  const switchedModel =
    offer &&
    !resumed &&
    currentModel &&
    baselineModelId &&
    currentModel.id !== baselineModelId
      ? currentModel.name
      : undefined;

  const title =
    kind === 'blocked'
      ? 'Blocked by provider safety'
      : kind === 'rerouted'
        ? 'Model rerouted'
        : 'Model held back on this';

  const pill = resumed
    ? 'Continued'
    : kind === 'rerouted'
      ? 'Safety check'
      : 'Safety limit';

  const canContinue =
    kind !== 'rerouted' && offer && !resumed && Boolean(onRetry);

  const canSwitch = offer && !resumed && Boolean(onSwitchModel);

  const actions: TranscriptNoticeAction[] = [];

  if (canSwitch && canContinue) {
    actions.push(
      {label: 'Switch model', onClick: onSwitchModel!, variant: 'outline'},
      {label: 'Continue', onClick: onRetry!, variant: 'primary'},
    );
  } else if (canContinue) {
    actions.push({label: 'Continue', onClick: onRetry!, variant: 'primary'});
  } else if (canSwitch) {
    actions.push({
      label: 'Switch model',
      onClick: onSwitchModel!,
      variant: 'primary',
    });
  }

  return (
    <TranscriptNotice
      status={resumed ? 'done' : kind === 'blocked' ? 'error' : 'info'}
      title={title}
      icon={<ShieldAlertIcon />}
      pill={pill}
      actions={actions.length > 0 ? actions : undefined}
    >
      {text}
      {canContinue &&
        (switchedModel ? (
          <>
            {' '}
            Switched to{' '}
            <span className="font-medium text-ink">{switchedModel}</span>.
            Continue picks up from the last finished step.
          </>
        ) : kind === 'blocked' ? (
          ' Work up to the last finished step is saved, and Continue picks up from there.'
        ) : null)}
    </TranscriptNotice>
  );
}

/** The turn stopped short of the context window: why, and how to go on. Not an error, so it reads as info. */
function ContextFullNotice({text, offer}: {text: string; offer: boolean}) {
  const onCondense = useContext(CondenseContext);
  const canContinue = offer && onCondense;

  return (
    <TranscriptNotice
      status="info"
      title="Context window full"
      icon={<GaugeIcon />}
      action={
        canContinue
          ? {label: 'Condense and continue', onClick: onCondense}
          : undefined
      }
    >
      {text}
      {canContinue &&
        ' The earlier conversation can be condensed into observations, and the agent continues from those. The full history is kept.'}
    </TranscriptNotice>
  );
}

/**
 * Sits under a finished reply: its actions and when the turn finished, hidden until the turn is hovered so they
 * don't compete with the conversation. A turn without a work block also shows its memory marks here, which stay in
 * view: seeing them is how the user knows what the agent knows about them.
 *
 * Built like an activity row (same inset, gap, text size and dots), so its first icon sits on the chevrons' column
 * whether or not the fork and time are there.
 */
function TurnFooter({
  reply,
  at,
  onFork,
  memory,
  marks,
  onRetryMemory,
  inline = false,
}: {
  /** Sits in another row (a bot's "Show work" line) instead of a line of its own. */
  inline?: boolean;
  reply?: string;
  at?: number;
  onFork?: () => void;
  memory: ReturnType<typeof memorySummary>;
  /** What a turn without a work block was given from long-term memory and taught it: always shown, unlike the rest. */
  marks?: Marks;
  /** Retries a failed memory save on this turn. */
  onRetryMemory?: () => void;
}) {
  // Always-visible memory states (saving or failed) sit flush left so they don't float past invisible hover-only items.
  const memoryAlwaysVisible = Boolean(memory?.pending);
  const hasMeta = Boolean(reply || onFork || at !== undefined);

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-1.5 gap-y-1 type-small text-muted-soft',
        inline ? 'flex-1' : '-mt-1 px-1.5 py-[3px]',
      )}
    >
      {memoryAlwaysVisible && memory && (
        <MemoryChip summary={memory} onRetry={onRetryMemory} />
      )}
      {memoryAlwaysVisible && hasMeta && (
        <span className="opacity-0 transition-opacity duration-(--duration-fast) ease-(--ease-out) group-hover/turn:opacity-100 [@media(hover:none)]:opacity-100">
          <Dot />
        </span>
      )}
      {onFork && <ForkButton onClick={onFork} />}
      {reply && (
        <CopyButton
          text={reply}
          label="Copy as Markdown"
          className="-my-1 text-muted-soft group-hover/turn:opacity-100 [&_svg]:size-3"
        />
      )}
      {at !== undefined && (
        <time
          dateTime={new Date(at).toISOString()}
          title={FULL_DATE_FMT.format(at)}
          className="opacity-0 transition-opacity duration-(--duration-fast) ease-(--ease-out) group-hover/turn:opacity-100 [@media(hover:none)]:opacity-100"
        >
          {finishedAt(at)}
        </time>
      )}
      {!memoryAlwaysVisible && memory && hasMeta && (
        <span className="opacity-0 transition-opacity duration-(--duration-fast) ease-(--ease-out) group-hover/turn:opacity-100 [@media(hover:none)]:opacity-100">
          <Dot />
        </span>
      )}
      {!memoryAlwaysVisible && memory && (
        <MemoryChip summary={memory} onRetry={onRetryMemory} />
      )}
      {marks && <MemoryMarks {...marks} className="ml-auto" />}
    </div>
  );
}

const FULL_DATE_FMT = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'full',
  timeStyle: 'short',
});

const MEDIUM_DATE_FMT = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const RELATIVE_TIME_FMT = new Intl.RelativeTimeFormat(undefined, {
  numeric: 'auto',
});

/** "just now", "5 minutes ago" or "3 hours ago" within the last day; otherwise a plain date and time. */
function finishedAt(ms: number): string {
  const minutes = Math.floor((Date.now() - ms) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return RELATIVE_TIME_FMT.format(-minutes, 'minute');
  if (minutes < 24 * 60)
    return RELATIVE_TIME_FMT.format(-Math.floor(minutes / 60), 'hour');

  return MEDIUM_DATE_FMT.format(ms);
}

/** Faint until hovered, so it doesn't compete with the conversation. */
function ForkButton({onClick}: {onClick: () => void}) {
  return (
    <div className="flex">
      <Tooltip>
        <TooltipTrigger
          render={<button type="button" />}
          onClick={onClick}
          aria-label="Start a new thread from this point"
          className="inline-flex cursor-pointer items-center text-muted-soft opacity-0 transition-[color,opacity] duration-(--duration-fast) ease-(--ease-out) hover:text-ink hover:opacity-100 focus-visible:opacity-100 group-hover/turn:opacity-60 [@media(hover:none)]:opacity-60"
        >
          <ForkIcon size={12} />
        </TooltipTrigger>
        <TooltipContent>Start a new thread from this point</TooltipContent>
      </Tooltip>
    </div>
  );
}

/** Thumbnails already loaded, by thread and attachment, so revisiting a thread shows them at once. */
