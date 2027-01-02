import type {
  CoreEvent,
  MessageIntent,
  MessageWhileRunning,
} from '@n8n-werk/protocol';
import type {
  AppSettings,
  BotQueuePauseReason,
  QueuedMessage,
  SessionInfo,
  AppState,
} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useRef, useState, useLayoutEffect} from 'react';

import {type PendingAttachment, toAttachmentInputs} from '@/features/composer';
import {
  clearFreshWorktree,
  freshWorktree,
  setStartThreadsIn,
} from '@/features/composer/fresh-worktree';
import {homePlacement} from '@/features/sidebar/project-places';
import {type Action, type Answer, emptyTranscript} from '@/features/transcript';
import {type ChimeKind, playChime} from '@/lib/chime';
import {
  host,
  HOST_RECONNECTED_EVENT,
  NEW_THREAD_EVENT,
  OPEN_BOARD_EVENT,
  OPEN_OVERVIEW_EVENT,
  OPEN_THREAD_EVENT,
  type ProjectPageRequest,
} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {showNotice} from '@/lib/notify';

import {runningTurnPrompt} from './running-turn-prompt';
import {SessionCache} from './session-cache';
import {shareStructure} from './share-structure';
import {onlyProgress, onlyStreams, TranscriptStore} from './transcript-store';
import type {Chimed} from './use-next-needy';

/** How far behind the transcript the shell's copy may be when only subagents' progress changed. */
if (typeof window !== 'undefined')
  (window as Window & {__boxySenderHook?: boolean}).__boxySenderHook = true;

const SHELL_LAG_MS = 250;

/** How long to wait for a navigation push before asking the host for the current state. */
const OPEN_FALLBACK_MS = 3000;

/**
 * How long a cold (uncached) thread switch waits before tearing down the previous transcript to a blank view.
 * Local hosts typically answer in 10-25ms, so deferring avoids a wasted unmount/re-render commit that blocks the
 * MessagePort queue and flashes a blank screen; slower remote hosts still show the loading state after this delay.
 */
const COLD_BLANK_DELAY_MS = 80;

function sameQueued(
  a: readonly QueuedMessage[],
  b: readonly QueuedMessage[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;

  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.text !== y.text ||
      x.steering !== y.steering ||
      x.interrupting !== y.interrupting ||
      x.botQueue !== y.botQueue
    )
      return false;
  }

  return true;
}

function sameSessionMeta(a: SessionInfo | null, b: SessionInfo): boolean {
  if (!a) return false;

  return (
    a.threadId === b.threadId &&
    a.workspaceId === b.workspaceId &&
    a.modelLabel === b.modelLabel &&
    a.modelId === b.modelId &&
    a.contextWindow === b.contextWindow &&
    a.threadContextLimit === b.threadContextLimit &&
    a.threadPolicy === b.threadPolicy &&
    a.threadNetwork === b.threadNetwork &&
    a.threadEffort === b.threadEffort &&
    a.threadFast === b.threadFast &&
    a.threadSubagentModelId === b.threadSubagentModelId &&
    a.threadSubagentEffort === b.threadSubagentEffort &&
    a.sandbox === b.sandbox &&
    a.error === b.error &&
    a.errorSource === b.errorSource &&
    a.promptSuggestion === b.promptSuggestion &&
    a.hasEarlierEvents === b.hasEarlierEvents &&
    a.earliestSeq === b.earliestSeq &&
    a.totalEventCount === b.totalEventCount &&
    a.omittedFinishedTurns === b.omittedFinishedTurns &&
    a.botQueuePaused === b.botQueuePaused &&
    a.botQueuePauseReason === b.botQueuePauseReason &&
    a.spend?.cost === b.spend?.cost &&
    a.spend?.calls === b.spend?.calls &&
    a.spend?.planCost === b.spend?.planCost &&
    sameQueued(a.queued, b.queued)
  );
}

function sameWorkspaceSwitch(a: AppState, b: AppState): boolean {
  if (a === b) return true;

  if (
    a.activeWorkspaceId !== b.activeWorkspaceId ||
    a.activeThreadId !== b.activeThreadId ||
    a.activeWorktreeId !== b.activeWorktreeId ||
    a.activePlacement !== b.activePlacement ||
    Boolean(a.overview) !== Boolean(b.overview) ||
    Boolean(a.board) !== Boolean(b.board) ||
    a.workspaces.length !== b.workspaces.length ||
    a.threads.length !== b.threads.length ||
    a.gitJobs.length !== b.gitJobs.length
  ) {
    return false;
  }

  for (let i = 0; i < a.workspaces.length; i++) {
    if (a.workspaces[i] !== b.workspaces[i]) return false;
  }

  for (let i = 0; i < a.gitJobs.length; i++) {
    if (a.gitJobs[i] !== b.gitJobs[i]) return false;
  }

  for (let i = 0; i < a.threads.length; i++) {
    const x = a.threads[i]!;
    const y = b.threads[i]!;
    if (x === y) continue;

    if (
      x.id !== y.id ||
      x.unread !== y.unread ||
      x.failed !== y.failed ||
      x.interrupted !== y.interrupted ||
      x.status !== y.status ||
      x.lastTurnStatus !== y.lastTurnStatus ||
      x.updatedAt !== y.updatedAt ||
      x.title !== y.title ||
      x.worktreeId !== y.worktreeId ||
      x.pinned !== y.pinned ||
      x.archivedAt !== y.archivedAt
    ) {
      return false;
    }
  }

  return true;
}

/** A message the user sent and then stopped before the agent did anything, to put back in the composer. */
export interface Restored {
  text: string;
  files: PendingAttachment[];
}

interface Callbacks {
  /** First settings load, e.g. to open settings when no model can run yet. */
  onSettingsLoaded(settings: AppSettings): void;
  /**
   * A session is shown; `navigated` when it's a different project or thread than before. `replaced` when that's only
   * because the open thread was archived or deleted and main put another (the next in the list, or a blank one) in its
   * place: the user didn't go anywhere.
   */
  onSessionShown(
    info: SessionInfo,
    navigated: boolean,
    replaced: boolean,
  ): void;
}

/** Loads settings, workspace and the open session, and keeps them in sync with pushes from main. */
export function useAppState(callbacks: Callbacks) {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [workspace, setWorkspace] = useState<AppState | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const retryBootstrapRef = useRef<(() => void) | null>(null);
  const skipBootstrapRef = useRef<(() => void) | null>(null);
  const retryLoad = useCallback(() => {
    setLoadError(null);
    retryBootstrapRef.current?.();
  }, []);

  const skipLoad = useCallback(() => {
    skipBootstrapRef.current?.();
  }, []);

  // The live transcript is in a store the transcript view subscribes to. The shell gets a copy that skips frames of
  // nothing but streamed text, so a reply being written doesn't re-render the sidebar, composer and the rest each frame.
  const [store] = useState(() => new TranscriptStore());
  const [transcript, setShellTranscript] = useState(emptyTranscript);
  // With several subagents running their progress arrives many times a second; each copy re-renders the whole shell
  // and recomputes what it derives from the transcript (file changes, artifacts), so those wait a moment and go together.
  const shellTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dispatch = useCallback(
    (action: Action) => {
      const next = store.dispatch(action);
      if (onlyStreams(action)) return;

      if (onlyProgress(action)) {
        shellTimer.current ??= setTimeout(() => {
          shellTimer.current = null;
          setShellTranscript(store.get());
        }, SHELL_LAG_MS);

        return;
      }

      if (shellTimer.current) clearTimeout(shellTimer.current);
      shellTimer.current = null;
      setShellTranscript(next);
    },
    [store],
  );

  useEffect(
    () => () => {
      if (shellTimer.current) clearTimeout(shellTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (settings) setStartThreadsIn(settings.startThreadsIn);
  }, [settings]);

  const [queued, setQueued] = useState<QueuedMessage[]>([]);
  const [botQueueState, setBotQueueState] = useState<{
    paused: boolean;
    reason?: BotQueuePauseReason;
  }>({paused: false});

  const latest = useRef(callbacks);
  useLayoutEffect(() => {
    latest.current = callbacks;
  });

  // Background threads keep streaming events; only the open thread's belong in the transcript.
  const openThread = useRef<string | null>(null);
  const openProject = useRef<string | null>(null);
  const openOverview = useRef(false);
  const openBoard = useRef(false);
  const seenSession = useRef(false);
  const lastWorkspace = useRef<AppState | null>(null);
  // The projects that are bots' places: a turn finishing there chimes as a bot.
  const botProjects = useRef<ReadonlySet<string>>(new Set());
  const mutedBotProjects = useRef<ReadonlySet<string>>(new Set());
  const mutedBotIds = useRef<ReadonlySet<string>>(new Set());
  // The last chime, so the title bar can say which thread it was.
  const [chimed, setChimed] = useState<Chimed | null>(null);
  // A message on its way to starting a turn, before the transcript shows the agent running.
  const [sending, setSending] = useState(false);
  const attemptRef = useRef<{stopped: boolean} | null>(null);
  // The last message the user sent, with its files, to give back if they stop it before the agent does anything.
  const lastSent = useRef<Restored | null>(null);
  // Each thread's running user turn prompt, keyed by thread ID so switching threads never bleeds prompts.
  const startedText = useRef<Map<string, string>>(new Map());
  // How many turns the open thread has. When a withdrawn turn was its only one, main swaps it for a blank thread, which
  // clears the composer; the message waits here until that blank thread is shown.
  const turns = useRef(0);
  const restoreOnShow = useRef<Restored | null>(null);
  const [restored, setRestored] = useState<Restored | null>(null);
  // A thread opened here and shown at once, while main switches to it and sends its session.
  const opening = useRef<{
    thread: string;
    placeOf: AppState;
    cachedCount?: number;
    cachedLastSeq?: number;
    deferred?: boolean;
  } | null>(null);

  const [openingThread, setOpeningThread] = useState<string | null>(null);
  const [hasEarlierEvents, setHasEarlierEvents] = useState(false);
  const [loadingEarlierEvents, setLoadingEarlierEvents] = useState(false);
  const earliestSeqRef = useRef<number | null>(null);
  const loadingEarlierRef = useRef(false);
  const sessionCacheRef = useRef<SessionCache | null>(null);
  const shownSession = useRef(session);
  useLayoutEffect(() => {
    shownSession.current = session;
  });

  useEffect(() => {
    // Streamed events are applied once per frame rather than one at a time: a reply arrives token by token.
    let pending: CoreEvent[] = [];
    let frame = 0;
    // The open thread's last applied event. A push past the next one means some were missed (the renderer reloaded
    // mid-turn, or a getSession raced the stream): the gap is fetched from the host before anything newer is applied.
    let lastSeq = -1;
    let catchingUp: CoreEvent[] | null = null;

    const sessionCache = new SessionCache();
    sessionCacheRef.current = sessionCache;

    const flush = () => {
      frame = 0;
      const events = pending;
      pending = [];
      if (!events.length) return;
      const previous = store.get();
      dispatch({type: 'events', events});
      sessionCache.apply(events, previous, store.get());
    };

    const leaveThread = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      sessionCache.apply(pending);
      pending = [];
    };

    let coldBlankTimer: ReturnType<typeof setTimeout> | undefined;

    const showSession = (
      info: SessionInfo,
      navigated: boolean,
      replaced = false,
    ) => {
      const incomingLastSeq = info.events.at(-1)?.seq ?? -1;
      const cachedHit =
        opening.current !== null &&
        opening.current.thread === info.threadId &&
        opening.current.cachedCount === info.events.length &&
        opening.current.cachedLastSeq === incomingLastSeq;

      clearTimeout(coldBlankTimer);
      coldBlankTimer = undefined;
      leaveThread();
      opening.current = null;
      setOpeningThread(null);
      // The first session is the one we launched into, even if a push beats getSession.
      const first = !seenSession.current;
      seenSession.current = true;
      openThread.current = info.threadId;
      openProject.current = info.workspaceId;
      openOverview.current =
        info.threadId === null && Boolean(lastWorkspace.current?.overview);

      openBoard.current =
        info.threadId === null && Boolean(lastWorkspace.current?.board);

      // On a cache hit, preserve pagination state from the cached session so previously-loaded
      // earlier pages aren't discarded and offered again as duplicates.
      const priorCached =
        cachedHit && info.threadId
          ? sessionCache.get(info.threadId)
          : undefined;

      const effectiveInfo: SessionInfo = priorCached
        ? {
            ...info,
            hasEarlierEvents: priorCached.info.hasEarlierEvents,
            earliestSeq: priorCached.info.earliestSeq,
            totalEventCount:
              priorCached.info.totalEventCount ?? info.totalEventCount,
            omittedFinishedTurns: priorCached.info.omittedFinishedTurns,
          }
        : info;

      // On a warm cache hit where metadata is unchanged, skip redundant React state updates and shell re-render.
      const metaUnchanged =
        cachedHit && sameSessionMeta(shownSession.current, effectiveInfo);

      if (!metaUnchanged) {
        // Don't retain 10k-100k raw CoreEvents in React state once reduced into Transcript.
        setSession(
          effectiveInfo.events.length > 0
            ? {...effectiveInfo, events: [], eventsOmitted: true}
            : effectiveInfo,
        );

        setHasEarlierEvents(Boolean(effectiveInfo.hasEarlierEvents));
        setQueued(effectiveInfo.queued);
        setBotQueueState({
          paused: Boolean(effectiveInfo.botQueuePaused),
          reason: effectiveInfo.botQueuePauseReason,
        });
      }

      earliestSeqRef.current = effectiveInfo.earliestSeq ?? null;
      loadingEarlierRef.current = false;
      setLoadingEarlierEvents(false);

      if (!cachedHit) {
        dispatch({type: 'load', events: info.events});
      }

      lastSeq = incomingLastSeq;
      catchingUp = null;

      if (!metaUnchanged) {
        turns.current = sessionCache.save(effectiveInfo, store.get());
      } else if (priorCached) {
        turns.current = priorCached.turns;
      }

      if (info.threadId && info.events.length > 0) {
        const prompt = runningTurnPrompt(info.events);
        if (prompt !== null) startedText.current.set(info.threadId, prompt);
        else startedText.current.delete(info.threadId);
      }

      if (!cachedHit || navigated || replaced) {
        latest.current.onSessionShown(info, !first && navigated, replaced);
      }

      if (restoreOnShow.current) {
        setRestored(restoreOnShow.current);
        restoreOnShow.current = null;
      }
    };

    let disposed = false;
    let loadGen = 0;

    const BOTS_RETRY_DELAYS_MS = [500, 1500, 3000, 5000] as const;
    let botsRetryAttempt = 0;
    let botsRetryTimer: ReturnType<typeof setTimeout> | null = null;

    const clearBotsRetry = () => {
      if (botsRetryTimer !== null) {
        clearTimeout(botsRetryTimer);
        botsRetryTimer = null;
      }
    };

    const fetchBots = () => {
      clearBotsRetry();

      void host
        .listBots()
        .then(v => {
          if (disposed) return;
          botsRetryAttempt = 0;
          botProjects.current = new Set(v.bots.map(b => b.workspaceId));
          mutedBotProjects.current = new Set(
            v.bots.filter(b => b.muted).map(b => b.workspaceId),
          );

          mutedBotIds.current = new Set(
            v.bots.filter(b => b.muted).map(b => b.id),
          );
        })
        .catch(() => {
          if (disposed) return;
          const delay = BOTS_RETRY_DELAYS_MS[botsRetryAttempt];

          if (delay !== undefined) {
            botsRetryAttempt++;
            botsRetryTimer = setTimeout(() => {
              botsRetryTimer = null;
              if (!disposed) fetchBots();
            }, delay);
          }
        });
    };

    const loadBots = () => {
      botsRetryAttempt = 0;
      fetchBots();
    };

    const loadInitial = () => {
      const gen = ++loadGen;

      const onBootstrapError = (err: unknown) => {
        if (disposed || gen !== loadGen) return;
        setLoadError(
          prev => prev ?? (ipcErrorMessage(err) || 'Failed to load workspace'),
        );
      };

      void host
        .getSettings()
        .then(s => {
          if (disposed || gen !== loadGen) return;
          setSettings(s);
          latest.current.onSettingsLoaded(s);
        })
        .catch(onBootstrapError);

      void host
        .getAppState()
        .then(w => {
          if (disposed || gen !== loadGen) return;
          lastWorkspace.current ??= w;
          if (openThread.current === null && lastWorkspace.current.overview)
            openOverview.current = true;
          if (openThread.current === null && lastWorkspace.current.board)
            openBoard.current = true;
          setWorkspace(lastWorkspace.current);
        })
        .catch(onBootstrapError);

      void host
        .getSession()
        .then(info => {
          if (disposed || gen !== loadGen) return;
          showSession(info, false);
        })
        .catch(onBootstrapError);

      loadBots();
    };

    const skipSession = () => {
      if (disposed) return;
      ++loadGen;
      setLoadError(null);
      const ws = lastWorkspace.current;
      const nonBotProject =
        ws?.workspaces.find(
          p =>
            p.id === ws.activeWorkspaceId &&
            !p.botId &&
            !botProjects.current.has(p.id),
        ) ??
        ws?.workspaces.find(p => !p.botId && !botProjects.current.has(p.id));

      const showFallback = () => {
        if (disposed) return;
        showSession(
          {
            workspaceId: nonBotProject?.id ?? ws?.activeWorkspaceId ?? null,
            threadId: null,
            modelLabel: null,
            modelId: null,
            contextWindow: null,
            threadContextLimit: null,
            threadPolicy: null,
            threadNetwork: null,
            threadEffort: null,
            threadFast: null,
            threadSubagentModelId: null,
            threadSubagentEffort: null,
            pricing: null,
            spend: null,
            sandbox: null,
            error: null,
            errorSource: null,
            events: [],
            queued: [],
          },
          false,
        );
      };

      if (!nonBotProject) {
        showFallback();

        return;
      }

      void host.newThread(nonBotProject.id).catch(showFallback);
    };

    retryBootstrapRef.current = loadInitial;
    skipBootstrapRef.current = skipSession;
    loadInitial();

    const offBots = host.onBotsChanged(loadBots);

    const catchUp = (threadId: string) => {
      void host
        .threadEventsSince(threadId, lastSeq)
        .catch(() => ({resumed: true, events: [] as CoreEvent[]}))
        .then(({resumed, events}) => {
          if (openThread.current !== threadId || !catchingUp) return;
          const buffered = catchingUp;
          catchingUp = null;

          if (!resumed) {
            // The host couldn't pick up where this left off: start again from its whole log.
            cancelAnimationFrame(frame);
            frame = 0;
            pending = [];
            dispatch({type: 'load', events});
            const cached = sessionCache.get(threadId);
            if (cached)
              turns.current = sessionCache.save(
                {...cached.info, events},
                store.get(),
              );
            lastSeq = events.at(-1)?.seq ?? -1;
          } else for (const e of events) apply(e);

          for (const e of buffered) apply(e);
        });
    };

    const offEvent = host.onEvent(event => {
      if (event.sessionId !== openThread.current) return;

      if (catchingUp) {
        catchingUp.push(event);

        return;
      }

      if (event.seq > lastSeq + 1 && lastSeq >= 0) {
        catchingUp = [event];
        catchUp(event.sessionId);

        return;
      }

      apply(event);
    });

    function apply(event: CoreEvent) {
      // Already applied: in the loaded events, or both pushed and fetched while catching up.
      if (event.seq <= lastSeq) return;
      lastSeq = event.seq;
      pending.push(event);

      // Turn boundaries apply at once, so status changes aren't a frame late; deltas wait for the frame.
      if (event.type === 'turn.started' || event.type === 'turn.finished') {
        cancelAnimationFrame(frame);
        flush();
      } else if (!frame) frame = requestAnimationFrame(flush);

      if (event.type === 'turn.started') {
        turns.current++;

        if (event.intent || event.external) {
          startedText.current.delete(event.sessionId);
        } else {
          startedText.current.set(event.sessionId, event.text);
        }
      }

      // Stopped before the agent did anything: main took the turn back, so the message goes back in the box.
      if (event.type === 'turn.finished') {
        const text = startedText.current.get(event.sessionId) ?? null;
        startedText.current.delete(event.sessionId);

        if (event.withdrawn && text !== null) {
          const sent = lastSent.current;
          const message = {text, files: sent?.text === text ? sent.files : []};
          turns.current = Math.max(0, turns.current - 1);
          if (turns.current === 0) restoreOnShow.current = message;
          else setRestored(message);
        }
      }
    }

    const offSession = host.onSessionChanged(info => {
      // The thread shown before, refreshed while main is still switching: it would show the old thread for a moment.
      // Should main open somewhere else instead, the fallback in onOpen asks for that.
      if (opening.current && info.threadId !== opening.current.thread) return;
      // Main pushes the workspace before the session, so the thread that was open is already archived or gone in it.
      const was = openThread.current;
      const before = lastWorkspace.current?.threads.find(t => t.id === was);
      const nowOverview =
        info.threadId === null && Boolean(lastWorkspace.current?.overview);

      const nowBoard =
        info.threadId === null && Boolean(lastWorkspace.current?.board);

      const navigated =
        info.threadId !== was ||
        info.workspaceId !== openProject.current ||
        nowOverview !== openOverview.current ||
        nowBoard !== openBoard.current;

      // Main opens the next thread in the list, or a blank one when there's none.
      const replaced =
        opening.current?.thread !== info.threadId &&
        !nowOverview &&
        !nowBoard &&
        was !== null &&
        info.threadId !== was &&
        info.workspaceId === openProject.current &&
        (!before || !!before.archivedAt);

      // Only settings changed, or a remote SSE push omitted a large event log: reuse the transcript when we already
      // have this thread loaded without a load error, otherwise fetch the full session over gzipped HTTP.
      if (info.eventsOmitted) {
        const expectedThread = opening.current?.thread ?? info.threadId;
        const canReuseTranscript =
          !navigated &&
          seenSession.current &&
          !opening.current &&
          shownSession.current?.errorSource !== 'thread';

        if (canReuseTranscript) {
          setSession(prev =>
            prev && prev.threadId === info.threadId
              ? {
                  ...info,
                  hasEarlierEvents:
                    info.hasEarlierEvents ?? prev.hasEarlierEvents,
                  earliestSeq: info.earliestSeq ?? prev.earliestSeq,
                  totalEventCount: info.totalEventCount ?? prev.totalEventCount,
                  omittedFinishedTurns:
                    info.omittedFinishedTurns ?? prev.omittedFinishedTurns,
                }
              : info,
          );

          setQueued(info.queued);
          setBotQueueState({
            paused: Boolean(info.botQueuePaused),
            reason: info.botQueuePauseReason,
          });
        } else {
          // Not the thread shown here, just switched to it, or retrying after a thread load error: fetch full events.
          void host.getSession().then(full => {
            if (disposed) return;
            if (opening.current && full.threadId !== opening.current.thread)
              return;
            if (
              !opening.current &&
              (full.threadId !== expectedThread ||
                (!navigated && openThread.current !== expectedThread))
            )
              return;
            showSession(full, navigated, replaced);
          });
        }

        return;
      }

      showSession(info, navigated, replaced);
    });

    // Opening a thread switches everything to it in one step: the sidebar, rail, header and tabs show it straight away
    // with an empty transcript, rather than the old thread lingering until main has switched (a few hundred ms on a
    // big workspace) and then everything but the sidebar jumping at once. The session fills it in when it comes.
    let fallback: ReturnType<typeof setTimeout> | undefined;

    const restoreThread = (id: string) => {
      const cached = sessionCache.get(id);
      lastSeq = cached?.lastSeq ?? -1;
      turns.current = cached?.turns ?? 0;
      setQueued(cached?.info.queued ?? []);
      setBotQueueState({
        paused: Boolean(cached?.info.botQueuePaused),
        reason: cached?.info.botQueuePauseReason,
      });

      dispatch({
        type: 'restore',
        transcript: cached?.transcript ?? emptyTranscript,
      });

      setHasEarlierEvents(Boolean(cached?.info.hasEarlierEvents));
      earliestSeqRef.current = cached?.info.earliestSeq ?? null;
      loadingEarlierRef.current = false;
      setLoadingEarlierEvents(false);

      return cached;
    };

    // Page requests can finish before the workspace pushes arrive. Consume the selections in order, but
    // always show the last click, even when the user switched back before the first push arrived.
    let pendingPages: {workspaceId: string; board: boolean}[] = [];
    let pageFallback: ReturnType<typeof setTimeout> | undefined;

    const showWorkspace = (ws: AppState) => {
      if (!pendingPages.length) return setWorkspace(ws);
      if (
        ws.activeWorkspaceId !== pendingPages[0]?.workspaceId ||
        !(ws.overview || ws.board)
      )
        pendingPages = [];
      while (pendingPages[0]?.board === Boolean(ws.board)) pendingPages.shift();
      const page = pendingPages.at(-1);
      setWorkspace(
        page && page.board !== Boolean(ws.board)
          ? {...ws, board: page.board, overview: !page.board}
          : ws,
      );
    };

    const applyThreadSelection = (
      base: AppState,
      target: AppState['threads'][number],
    ): AppState => ({
      ...base,
      activeWorkspaceId: target.workspaceId,
      activeThreadId: target.id,
      activeWorktreeId: target.worktreeId ?? null,
      activePlacement: target.placement ?? homePlacement(base),
      overview: false,
      board: false,
      threads: target.unread
        ? base.threads.map(x =>
            x.id === target.id ? {...x, unread: false} : x,
          )
        : base.threads,
    });

    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      const ws = lastWorkspace.current;
      const t = ws?.threads.find(x => x.id === id);
      if (!ws || !t) return;

      if (id === openThread.current) {
        // Switching back to the currently shown thread while a deferred cold switch is pending: cancel the pending switch.
        if (opening.current && opening.current.thread !== id) {
          clearTimeout(coldBlankTimer);
          coldBlankTimer = undefined;
          clearTimeout(fallback);
          opening.current = null;
          setOpeningThread(null);
        }

        return;
      }

      if (id === opening.current?.thread) return;

      clearTimeout(coldBlankTimer);
      coldBlankTimer = undefined;

      const placeOf = applyThreadSelection(ws, t);

      const cached = sessionCache.get(id);

      if (cached) {
        leaveThread();
        catchingUp = null;
        openThread.current = id;
        openProject.current = t.workspaceId;
        openOverview.current = false;
        openBoard.current = false;
        restoreThread(id);
        setSession(cached.info);
        opening.current = {
          thread: id,
          placeOf,
          cachedCount: cached.eventCount,
          cachedLastSeq: lastSeq,
        };

        setOpeningThread(null);
        lastWorkspace.current = placeOf;
        showWorkspace(placeOf);
        if (seenSession.current)
          latest.current.onSessionShown(cached.info, true, false);
      } else {
        // Cold switch: let the host's workspace + session pushes drive a single swap instead of blocking the
        // main thread with an immediate blank teardown. If the host is slow (e.g. remote DB), blank after a beat.
        opening.current = {thread: id, placeOf, deferred: true};
        coldBlankTimer = setTimeout(() => {
          coldBlankTimer = undefined;
          if (
            disposed ||
            opening.current?.thread !== id ||
            !opening.current.deferred
          )
            return;
          const now = shownSession.current;
          leaveThread();
          catchingUp = null;
          openThread.current = id;
          openProject.current = t.workspaceId;
          openOverview.current = false;
          openBoard.current = false;
          restoreThread(id);
          const info: SessionInfo | null = now && {
            ...now,
            threadId: id,
            workspaceId: t.workspaceId,
            error: null,
            errorSource: null,
            spend: null,
            events: [],
            queued: [],
            promptSuggestion: null,
            hasEarlierEvents: undefined,
            earliestSeq: undefined,
            totalEventCount: undefined,
            omittedFinishedTurns: undefined,
          };

          const latestWs = lastWorkspace.current ?? placeOf;
          const latestThread = latestWs.threads.find(x => x.id === id) ?? t;
          const freshPlaceOf = applyThreadSelection(latestWs, latestThread);

          if (info) setSession(info);
          opening.current = {thread: id, placeOf: freshPlaceOf};
          setOpeningThread(id);
          lastWorkspace.current = freshPlaceOf;
          showWorkspace(freshPlaceOf);
          if (info && seenSession.current)
            latest.current.onSessionShown(info, true, false);
        }, COLD_BLANK_DELAY_MS);
      }

      // Main normally sends the session on its own; if it doesn't (the open failed), ask for what it has.
      clearTimeout(fallback);
      fallback = setTimeout(() => {
        if (disposed || opening.current?.thread !== id) return;
        void host
          .getSession()
          .then(full => {
            if (disposed || opening.current?.thread !== id) return;
            showSession(full, full.threadId !== id);
          })
          .catch(err => {
            if (disposed || opening.current?.thread !== id) return;
            opening.current = null;
            setOpeningThread(null);
            dispatch({type: 'error', text: ipcErrorMessage(err)});
          });
      }, OPEN_FALLBACK_MS);
    };

    window.addEventListener(OPEN_THREAD_EVENT, onOpen);

    // Cancel an in-flight thread open so its guard doesn't drop the incoming `{threadId: null}` session.
    const cancelOpening = () => {
      if (!opening.current) return;
      clearTimeout(fallback);
      fallback = undefined;
      clearTimeout(coldBlankTimer);
      coldBlankTimer = undefined;
      opening.current = null;
      setOpeningThread(null);
    };

    const onProjectPage = (e: Event) => {
      cancelOpening();
      const detail = (e as CustomEvent<ProjectPageRequest>).detail;
      const board = e.type === OPEN_BOARD_EVENT;
      const page = {workspaceId: detail.workspaceId, board};
      const ws = lastWorkspace.current;

      if (
        ws?.activeWorkspaceId === page.workspaceId &&
        (ws.overview || ws.board)
      ) {
        pendingPages.push(page);
        showWorkspace(ws);
      } else pendingPages = [];

      void detail.request.then(
        () => {
          if (disposed || pendingPages.at(-1) !== page) return;
          // A missed push can fold several clicks into one update. Resync rather than waiting for a skipped page.
          clearTimeout(pageFallback);
          pageFallback = setTimeout(() => {
            if (pendingPages.at(-1) !== page) return;
            void host
              .getAppState()
              .then(current => {
                if (disposed || pendingPages.at(-1) !== page) return;
                pendingPages = [];
                applyWorkspace(current);
              })
              .catch(() => {});
          }, OPEN_FALLBACK_MS);
        },
        err => {
          if (disposed) return;
          pendingPages = pendingPages.filter(p => p !== page);
          if (lastWorkspace.current) showWorkspace(lastWorkspace.current);
          showNotice({
            tone: 'error',
            title: board ? "Couldn't open Board" : "Couldn't open Overview",
            lines: [ipcErrorMessage(err)],
          });
        },
      );
    };

    window.addEventListener(OPEN_OVERVIEW_EVENT, onProjectPage);
    window.addEventListener(OPEN_BOARD_EVENT, onProjectPage);
    window.addEventListener(NEW_THREAD_EVENT, cancelOpening);

    // After a remote event stream drops and reconnects, refresh bots and catch up the open thread so a turn that
    // finished while disconnected never stays stuck streaming.
    const onReconnected = () => {
      loadBots();
      const id = openThread.current;
      if (!id || catchingUp) return;
      catchingUp = [];
      catchUp(id);
    };

    window.addEventListener(HOST_RECONNECTED_EVENT, onReconnected);

    const offQueue = host.onQueueChanged(
      ({threadId, queued, botQueuePaused, botQueuePauseReason}) => {
        const cached = sessionCache.get(threadId);

        if (cached) {
          cached.info = {
            ...cached.info,
            queued,
            botQueuePaused: Boolean(botQueuePaused),
            botQueuePauseReason,
          };
        }

        if (threadId === openThread.current) {
          setQueued(queued);
          setBotQueueState({
            paused: Boolean(botQueuePaused),
            reason: botQueuePauseReason,
          });
        }
      },
    );

    // A call of the open thread's ended: its spend moves without the rest of the session changing.
    const offSpend = host.onThreadSpendChanged(spend => {
      if (spend.threadId !== openThread.current) return;
      setSession(s => (s && s.threadId === spend.threadId ? {...s, spend} : s));
    });

    const applyWorkspace = (pushed: AppState) => {
      // Unchanged threads and projects keep their objects, so their rows don't re-render; a push that changed nothing
      // renders nothing.
      // A push from before main switched to the thread being opened still names the old one as active; the thread
      // shown stays the one opened.
      const o = opening.current;
      const adjusted =
        o && pushed.activeThreadId !== o.thread
          ? {
              ...pushed,
              activeWorkspaceId: o.placeOf.activeWorkspaceId,
              activeThreadId: o.placeOf.activeThreadId,
              activeWorktreeId: o.placeOf.activeWorktreeId,
              activePlacement: o.placeOf.activePlacement,
              overview: false,
              board: false,
              threads: pushed.threads.some(x => x.id === o.thread && x.unread)
                ? pushed.threads.map(x =>
                    x.id === o.thread ? {...x, unread: false} : x,
                  )
                : pushed.threads,
            }
          : pushed;

      // When deltas are applied inside the renderer, applyWorkspaceDelta already preserves object identity
      // for untouched projects and threads; only run shareStructure when a full clone came across the bridge.
      const rendererDeltas = Boolean(
        (
          (window.n8nWerk ?? window.n8nLoop) as
            | {onAppStateUpdate?: unknown}
            | undefined
        )?.onAppStateUpdate,
      );

      const next =
        lastWorkspace.current && !rendererDeltas
          ? shareStructure(lastWorkspace.current, adjusted)
          : adjusted;

      if (
        next === lastWorkspace.current ||
        (o &&
          !o.deferred &&
          pushed.activeThreadId === o.thread &&
          lastWorkspace.current &&
          sameWorkspaceSwitch(lastWorkspace.current, next))
      ) {
        return;
      }

      // Main marks a finished turn unread only when the user wasn't watching it; that's when to chime.
      // Only non-idle threads (typically 0-5) can transition to idle+unread, avoiding an O(T) Map allocation per tick.
      const prevThreads = lastWorkspace.current?.threads;
      let prevNonIdle: Set<string> | null = null;

      if (prevThreads && prevThreads !== next.threads) {
        for (let i = 0; i < prevThreads.length; i++) {
          const t = prevThreads[i]!;

          if (t.status !== 'idle' && !t.unread) {
            if (!prevNonIdle) prevNonIdle = new Set();
            prevNonIdle.add(t.id);
          }
        }
      }

      const finished =
        prevNonIdle && prevNonIdle.size > 0
          ? next.threads.filter(
              t =>
                prevNonIdle!.has(t.id) &&
                t.unread &&
                t.status === 'idle' &&
                !mutedBotProjects.current.has(t.workspaceId) &&
                !(t.privateTo && mutedBotIds.current.has(t.privateTo)),
            )
          : [];

      // Negative finishes (failed, stuck in a loop / step limit, context full) win so errors aren't masked by a
      // happy chime. Otherwise a bot's own work chimes as a bot, and a user's project thread wins when both finish.
      if (finished.length) {
        const isNegative = (
          status: (typeof finished)[number]['lastTurnStatus'],
        ) =>
          status === 'failed' ||
          status === 'step-limit' ||
          status === 'context-full';

        const nextBotProjectIds = new Set(
          next.workspaces.filter(p => p.botId).map(p => p.id),
        );

        const isBot = (t: (typeof finished)[number]) =>
          botProjects.current.has(t.workspaceId) ||
          nextBotProjectIds.has(t.workspaceId) ||
          Boolean(t.privateTo);

        const negative = finished.filter(t => isNegative(t.lastTurnStatus));
        let kind: ChimeKind;
        if (negative.length)
          kind = negative.every(isBot) ? 'bot-error' : 'error';
        else if (finished.every(isBot)) kind = 'bot';
        else kind = 'thread';

        if (playChime(kind)) {
          // The thread the sound was picked for, when several finished at once.
          const candidates = negative.length ? negative : finished;
          const heard = candidates.find(t => !isBot(t)) ?? candidates[0]!;
          setChimed({threadId: heard.id});
        }
      }

      lastWorkspace.current = next;
      showWorkspace(next);
    };

    const offWorkspace = host.onAppStateChanged(applyWorkspace);
    const offSettings = host.onSettingsChanged(setSettings);

    return () => {
      disposed = true;
      clearBotsRetry();
      retryBootstrapRef.current = null;
      skipBootstrapRef.current = null;
      cancelAnimationFrame(frame);
      clearTimeout(fallback);
      clearTimeout(coldBlankTimer);
      clearTimeout(pageFallback);
      window.removeEventListener(OPEN_THREAD_EVENT, onOpen);
      window.removeEventListener(OPEN_OVERVIEW_EVENT, onProjectPage);
      window.removeEventListener(OPEN_BOARD_EVENT, onProjectPage);
      window.removeEventListener(NEW_THREAD_EVENT, cancelOpening);
      window.removeEventListener(HOST_RECONNECTED_EVENT, onReconnected);
      offEvent();
      offSession();
      offQueue();
      offSpend();
      offWorkspace();
      offBots();
      offSettings();
    };
  }, [dispatch, store]);

  /**
   * Sends a message. If the user stops it before a turn starts, the message is given back through `restored`; messages
   * the app wrote (with an intent) are just dropped. With `threadId` it goes to that thread even if another one was
   * opened since it was asked for, e.g. an agent commit that waited for git to stage its files. Resolves whether a
   * turn started with it. `typed` is passed only by the composer, for text the user wrote there: never for a prompt
   * the app wrote.
   */
  const send = useCallback(
    async (
      text: string,
      attachments: PendingAttachment[],
      intent?: MessageIntent,
      threadId?: string | null,
      typed?: boolean,
    ): Promise<boolean> => {
      const attempt = {stopped: false};
      attemptRef.current = attempt;
      setSending(true);

      const giveBack = () => {
        if (!intent) setRestored({text, files: attachments});

        return false;
      };

      if (!intent) lastSent.current = {text, files: attachments};

      try {
        const inputs = await toAttachmentInputs(attachments);
        if (attempt.stopped) return giveBack();

        // A blank thread in the main checkout set to start in a new worktree asks the host to create it atomically on send.
        const ws = lastWorkspace.current;
        const workspaceId = ws?.activeWorkspaceId;
        const placement = ws?.activePlacement ?? 'local';
        const groupId = ws?.activeDraftGroupId;
        const fromMainPage = Boolean(
          !threadId && !intent && !ws?.activeThreadId && !ws?.activeWorktreeId,
        );

        const wantFresh = Boolean(
          fromMainPage &&
          workspaceId &&
          freshWorktree(workspaceId, placement, groupId),
        );

        const input = {
          text,
          attachments: inputs,
          ...(intent ? {intent} : {}),
          ...(wantFresh ? {freshWorktree: true} : {}),
          ...(typed && !intent ? {typed: true as const} : {}),
        };

        const capture = (
          window as Window & {
            __boxyCapture?: {
              hostCall: boolean;
              ackReceived: boolean;
              ackValue: boolean;
              ackError: boolean;
            };
          }
        ).__boxyCapture;
        if (capture) capture.hostCall = true;
        let started: boolean;
        try {
          started = await (threadId
            ? host.messageThread(threadId, input)
            : host.sendMessage(input));
          if (capture) {
            capture.ackReceived = true;
            capture.ackValue = Boolean(started);
          }
        } catch (error) {
          if (capture) capture.ackError = true;
          throw error;
        }

        // Either pick, a new worktree or the main checkout, was for this thread alone.
        if (started && fromMainPage && workspaceId) {
          clearFreshWorktree(workspaceId, placement, groupId);
        }

        if (!started) return giveBack();

        return true;
      } catch (err) {
        dispatch({type: 'error', text: ipcErrorMessage(err)});

        return giveBack();
      } finally {
        if (attemptRef.current === attempt) {
          attemptRef.current = null;
          setSending(false);
        }
      }
    },
    [dispatch],
  );

  /** The composer has taken the given-back message. */
  const clearRestored = useCallback(() => setRestored(null), []);

  /** Puts text in the composer, ahead of anything already typed, for the user to finish and send. */
  const draft = useCallback(
    (text: string) => setRestored({text, files: []}),
    [],
  );

  /**
   * Queues a message for when the running turn finishes. Pass `mode: 'queue'` to always queue instead of following
   * `messageWhileRunning`. Resolves whether the host took it; if not, one for the open thread is given back as in `send`.
   */
  const queue = useCallback(
    async (
      text: string,
      attachments: PendingAttachment[],
      intent?: MessageIntent,
      mode?: MessageWhileRunning,
      threadId?: string | null,
      /** As for `send`: only the composer passes it. */
      typed?: boolean,
    ): Promise<boolean> => {
      try {
        await host.queueMessage({
          text,
          attachments: await toAttachmentInputs(attachments),
          ...(intent ? {intent} : {}),
          ...(mode ? {mode} : {}),
          ...(threadId ? {threadId} : {}),
          ...(typed && !intent ? {typed: true as const} : {}),
        });

        return true;
      } catch (err) {
        dispatch({type: 'error', text: ipcErrorMessage(err)});
        if (!intent && !threadId) setRestored({text, files: attachments});

        return false;
      }
    },
    [dispatch],
  );

  /** Sends a queued message now, steers the running turn with it, or drops it. */
  const actOnQueued = useCallback(
    async (id: string, action: 'send' | 'steer' | 'unsteer' | 'remove') => {
      const threadId = openThread.current;
      if (!threadId) return;

      try {
        await host.queuedMessage(threadId, id, action);
      } catch (err) {
        dispatch({type: 'error', text: ipcErrorMessage(err)});
      }
    },
    [dispatch],
  );

  /** Pauses or resumes the open thread's bot message queue. */
  const setBotQueuePaused = useCallback(
    async (paused: boolean) => {
      const threadId = openThread.current;
      if (!threadId) return;

      try {
        await host.setBotQueuePaused(threadId, paused);
      } catch (err) {
        dispatch({type: 'error', text: ipcErrorMessage(err)});
      }
    },
    [dispatch],
  );

  /** Tells the host whether the user currently has text in a thread's composer box. */
  const setThreadComposing = useCallback(
    (composing: boolean, threadId: string) => {
      if (!threadId || threadId.startsWith('new:')) return;
      void host.setThreadActivity(threadId, {composing}).catch(() => {});
    },
    [],
  );

  const answer = useCallback<Answer>(
    async (requestId, approved, note, revised, remember) => {
      await host.send({
        type: 'approval.respond',
        requestId,
        decision: approved ? 'approve' : 'reject',
        note,
        revised,
        ...(approved && remember?.length ? {remember} : {}),
      });
    },
    [],
  );

  const stop = useCallback(() => {
    if (attemptRef.current) attemptRef.current.stopped = true;
    void host.send({type: 'session.cancel'});
  }, []);

  /** Branches the open thread after its first `turns` turns; main opens the new thread. */
  const fork = useCallback(
    async (turns: number): Promise<boolean> => {
      const threadId = openThread.current;
      if (!threadId) return false;

      try {
        await host.forkThread(threadId, turns);

        return true;
      } catch (err) {
        dispatch({type: 'error', text: ipcErrorMessage(err)});

        return false;
      }
    },
    [dispatch],
  );

  /** Fetches the next earlier page of events for a truncated huge thread and prepends them. */
  const loadEarlierEvents = useCallback(async (): Promise<boolean> => {
    const threadId = openThread.current;
    const beforeSeq = earliestSeqRef.current;
    if (!threadId || beforeSeq === null || loadingEarlierRef.current)
      return false;

    loadingEarlierRef.current = true;
    setLoadingEarlierEvents(true);

    try {
      const page = await host.getEarlierThreadEvents(threadId, beforeSeq);
      if (openThread.current !== threadId) return false;

      if (page.events.length > 0) {
        dispatch({type: 'prepend', events: page.events});
      }

      earliestSeqRef.current = page.earliestSeq;
      setHasEarlierEvents(page.hasMore);
      setSession(s =>
        s && s.threadId === threadId
          ? {
              ...s,
              hasEarlierEvents: page.hasMore,
              earliestSeq: page.earliestSeq ?? undefined,
              totalEventCount: page.totalCount,
              omittedFinishedTurns: page.omittedFinishedTurns ?? 0,
            }
          : s,
      );

      const cached = sessionCacheRef.current?.get(threadId);

      if (cached) {
        cached.info = {
          ...cached.info,
          hasEarlierEvents: page.hasMore,
          earliestSeq: page.earliestSeq ?? undefined,
          totalEventCount: page.totalCount,
          omittedFinishedTurns: page.omittedFinishedTurns ?? 0,
        };

        cached.transcript = store.get();
      }

      return true;
    } catch (err) {
      if (openThread.current === threadId)
        dispatch({type: 'error', text: ipcErrorMessage(err)});

      return false;
    } finally {
      loadingEarlierRef.current = false;
      setLoadingEarlierEvents(false);
    }
  }, [dispatch, store]);

  /** Rewinds the open thread to its first `turns` turns and resends `text` as the next turn. */
  const rewind = useCallback(
    async (turns: number, text: string) => {
      const threadId = openThread.current;
      if (!threadId) return;

      try {
        await host.rewindThread(threadId, turns, text);
      } catch (err) {
        dispatch({type: 'error', text: ipcErrorMessage(err)});
      }
    },
    [dispatch],
  );

  return {
    settings,
    setSettings,
    workspace,
    chimed,
    session,
    loadError,
    retryLoad,
    skipLoad,
    /** The thread being opened is shown and its session is on its way: the transcript is empty only until then. */
    opening: openingThread !== null,
    hasEarlierEvents,
    loadingEarlierEvents,
    loadEarlierEvents,
    transcript,
    transcriptStore: store,
    queued,
    botQueueState,
    sending,
    restored,
    clearRestored,
    draft,
    send,
    queue,
    actOnQueued,
    setBotQueuePaused,
    setThreadComposing,
    answer,
    stop,
    fork,
    rewind,
  };
}
