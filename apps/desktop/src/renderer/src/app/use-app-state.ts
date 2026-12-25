import type {
  CoreEvent,
  MessageIntent,
  MessageWhileRunning,
} from '@n8n-werk/protocol';
import type {NewThreadPage} from '@n8n-werk/protocol/host-api/inputs';
import type {
  AppSettings,
  BotQueuePauseReason,
  QueuedMessage,
  SessionInfo,
  Workspace,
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
import {newThreadKey} from '@/lib/places';
import {telemetry} from '@/lib/telemetry';

import {runningTurnPrompt} from './running-turn-prompt';
import {SessionCache} from './session-cache';
import {shareStructure} from './share-structure';
import {onlyProgress, onlyStreams, TranscriptStore} from './transcript-store';
import type {Chimed} from './use-next-needy';

/** How far behind the transcript the shell's copy may be when only subagents' progress changed. */
const SHELL_LAG_MS = 250;

/** How long to wait for a navigation push before asking the host for the current state. */
const OPEN_FALLBACK_MS = 3000;

/** A message the user stopped before the agent did anything, or the host refused, to put back in the composer. */
export interface Restored {
  text: string;
  files: PendingAttachment[];
  /** The thread or new thread's page it was written in, whose composer takes it once open; absent, the open one does. */
  draftKey?: string | null;
}

/** The new thread's page a workspace has open, when it has no thread open. */
const pageOf = (ws: Workspace | null): NewThreadPage | null =>
  ws?.activeProjectId
    ? {
        projectId: ws.activeProjectId,
        worktreeId: ws.activeWorktreeId,
        placement: ws.activePlacement,
        parentId: ws.activeDraftParentId ?? null,
        groupId: ws.activeDraftGroupId,
      }
    : null;

const pageKey = (p: NewThreadPage) =>
  newThreadKey(p.projectId, p.worktreeId, p.placement, p.parentId, p.groupId);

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
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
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
  const lastWorkspace = useRef<Workspace | null>(null);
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
  const [givenBack, setGivenBack] = useState<readonly Restored[]>([]);
  const putBack = useCallback(
    (message: Restored) => setGivenBack(all => [...all, message]),
    [],
  );

  // The new thread's page that's shown. Read from the workspace alone, whose selection changes all at once: the session
  // comes a moment later, so the two together could name a page that doesn't exist. Until the session of a thread that
  // was opened elsewhere comes, the page before it is still the one shown.
  const [onPage, setOnPage] = useState(workspace);
  if (workspace !== onPage && !workspace?.activeThreadId) setOnPage(workspace);
  const page = session && !session.threadId ? pageOf(onPage) : null;
  const blankKey = page && pageKey(page);
  const shownPage = useRef(page);
  useLayoutEffect(() => {
    shownPage.current = page;
  });

  const openKey = blankKey ?? session?.threadId;
  const restored =
    givenBack.find(m => !m.draftKey || m.draftKey === openKey) ?? null;

  // A thread opened here and shown at once, while main switches to it and sends its session.
  const opening = useRef<{
    thread: string;
    placeOf: Workspace;
    cachedCount?: number;
    cachedLastSeq?: number;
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
    // Whether the open thread has no transcript to reuse: it couldn't be loaded, or its first session is still to come.
    let unloaded = false;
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

      leaveThread();
      unloaded = Boolean(info.error) && !info.errorSource;
      opening.current = null;
      setOpeningThread(null);
      // The first session is the one we launched into, even if a push beats getSession.
      const first = !seenSession.current;
      seenSession.current = true;
      openThread.current = info.threadId;
      openProject.current = info.projectId;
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

      // Don't retain 10k-100k raw CoreEvents in React state once reduced into Transcript.
      setSession(
        effectiveInfo.events.length > 0
          ? {...effectiveInfo, events: [], eventsOmitted: true}
          : effectiveInfo,
      );

      setHasEarlierEvents(Boolean(effectiveInfo.hasEarlierEvents));
      earliestSeqRef.current = effectiveInfo.earliestSeq ?? null;
      loadingEarlierRef.current = false;
      setLoadingEarlierEvents(false);
      setQueued(effectiveInfo.queued);
      setBotQueueState({
        paused: Boolean(effectiveInfo.botQueuePaused),
        reason: effectiveInfo.botQueuePauseReason,
      });

      if (!cachedHit) {
        dispatch({type: 'load', events: info.events});
      }

      lastSeq = incomingLastSeq;
      catchingUp = null;
      turns.current = sessionCache.save(effectiveInfo, store.get());

      if (info.threadId && info.events.length > 0) {
        const prompt = runningTurnPrompt(info.events);
        if (prompt !== null) startedText.current.set(info.threadId, prompt);
        else startedText.current.delete(info.threadId);
      }

      latest.current.onSessionShown(info, !first && navigated, replaced);

      if (restoreOnShow.current) {
        putBack(restoreOnShow.current);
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
          botProjects.current = new Set(v.bots.map(b => b.projectId));
          mutedBotProjects.current = new Set(
            v.bots.filter(b => b.muted).map(b => b.projectId),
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
        .getWorkspace()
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
        ws?.projects.find(
          p =>
            p.id === ws.activeProjectId &&
            !p.botId &&
            !botProjects.current.has(p.id),
        ) ?? ws?.projects.find(p => !p.botId && !botProjects.current.has(p.id));

      const showFallback = () => {
        if (disposed) return;
        showSession(
          {
            projectId: nonBotProject?.id ?? ws?.activeProjectId ?? null,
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

    const catchUp = (threadId: string, buffered: CoreEvent[] = []) => {
      catchingUp = buffered;
      void host
        .threadEventsSince(threadId, lastSeq)
        .catch(() => ({resumed: true, events: [] as CoreEvent[]}))
        .then(({resumed, events}) => {
          if (openThread.current !== threadId || catchingUp !== buffered)
            return;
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
        catchUp(event.sessionId, [event]);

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
          else putBack(message);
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
        info.projectId !== openProject.current ||
        nowOverview !== openOverview.current ||
        nowBoard !== openBoard.current;

      // Main opens the next thread in the list, or a blank one when there's none.
      const replaced =
        !nowOverview &&
        !nowBoard &&
        was !== null &&
        info.threadId !== was &&
        info.projectId === openProject.current &&
        (!before || !!before.archivedAt);

      // Only settings changed, or a remote SSE push omitted a large event log: reuse the transcript when we already
      // have this thread open, otherwise fetch the full session over gzipped HTTP (which also handles switching).
      if (info.eventsOmitted) {
        const expectedThread = opening.current?.thread ?? info.threadId;

        if (
          !navigated &&
          seenSession.current &&
          !opening.current &&
          !unloaded
        ) {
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
          // Not the thread shown here (or we just switched to it, or it couldn't be loaded until now): its events come
          // with the whole session.
          void host.getSession().then(full => {
            if (opening.current && full.threadId !== opening.current.thread)
              return;
            if (!opening.current && full.threadId !== expectedThread) return;
            showSession(full, navigated, replaced);

            // The end of its turn can have been pushed while this was on its way, when the thread wasn't open yet.
            if (full.threadId && store.get().running) catchUp(full.threadId);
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
      unloaded =
        !cached || (Boolean(cached.info.error) && !cached.info.errorSource);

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
    let pendingPages: {projectId: string; board: boolean}[] = [];
    let pageFallback: ReturnType<typeof setTimeout> | undefined;

    const showWorkspace = (ws: Workspace) => {
      if (!pendingPages.length) return setWorkspace(ws);
      if (
        ws.activeProjectId !== pendingPages[0]?.projectId ||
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

    const onOpen = (e: Event) => {
      const id = (e as CustomEvent<string>).detail;
      const ws = lastWorkspace.current;
      const t = ws?.threads.find(x => x.id === id);
      if (!ws || !t || id === openThread.current) return;

      const now = shownSession.current;
      leaveThread();
      catchingUp = null;
      openThread.current = id;
      openProject.current = t.projectId;
      openOverview.current = false;
      openBoard.current = false;
      const cached = restoreThread(id);
      // Until the session comes, show the cached thread right away (or keep the old one's settings if uncached).
      const info: SessionInfo | null = cached
        ? cached.info
        : now && {
            ...now,
            threadId: id,
            projectId: t.projectId,
            error: null,
            errorSource: null,
            spend: null,
            events: [],
            omittedFinishedTurns: undefined,
            queued: [],
            // The thread left behind's guess isn't this one's.
            promptSuggestion: null,
          };

      if (info) setSession(info);

      const placeOf: Workspace = {
        ...ws,
        activeProjectId: t.projectId,
        activeThreadId: id,
        activeWorktreeId: t.worktreeId ?? null,
        activePlacement: t.placement ?? homePlacement(ws),
        overview: false,
        board: false,
        threads: t.unread
          ? ws.threads.map(x => (x.id === id ? {...x, unread: false} : x))
          : ws.threads,
      };

      opening.current = cached
        ? {
            thread: id,
            placeOf,
            cachedCount: cached.eventCount,
            cachedLastSeq: lastSeq,
          }
        : {thread: id, placeOf};

      setOpeningThread(cached ? null : id);
      lastWorkspace.current = placeOf;
      showWorkspace(placeOf);
      // A move from a blank new thread counts too: by the time its session comes, the thread is already the open one,
      // so it wouldn't read as navigated and a page over it (a new bot's) would stay.
      if (info && seenSession.current)
        latest.current.onSessionShown(info, true, false);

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
      opening.current = null;
      setOpeningThread(null);
    };

    const onProjectPage = (e: Event) => {
      cancelOpening();
      const detail = (e as CustomEvent<ProjectPageRequest>).detail;
      const board = e.type === OPEN_BOARD_EVENT;
      const page = {projectId: detail.projectId, board};
      const ws = lastWorkspace.current;

      if (ws?.activeProjectId === page.projectId && (ws.overview || ws.board)) {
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
              .getWorkspace()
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
      catchUp(id);
    };

    window.addEventListener(HOST_RECONNECTED_EVENT, onReconnected);

    const offKept = host.onWorktreesKept(({paths}) =>
      showNotice({
        tone: 'warning',
        title: `Kept ${paths.length} worktree ${paths.length === 1 ? 'folder' : 'folders'}`,
        lines: ['It wasn’t safe to delete what is in here:', ...paths],
        sticky: true,
      }),
    );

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

    const applyWorkspace = (pushed: Workspace) => {
      // Unchanged threads and projects keep their objects, so their rows don't re-render; a push that changed nothing
      // renders nothing.
      // A push from before main switched to the thread being opened still names the old one as active; the thread
      // shown stays the one opened.
      const o = opening.current;
      const adjusted =
        o && pushed.activeThreadId !== o.thread
          ? {
              ...pushed,
              activeProjectId: o.placeOf.activeProjectId,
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
            | {onWorkspaceUpdate?: unknown}
            | undefined
        )?.onWorkspaceUpdate,
      );

      const next =
        lastWorkspace.current && !rendererDeltas
          ? shareStructure(lastWorkspace.current, adjusted)
          : adjusted;

      if (next === lastWorkspace.current) return showWorkspace(next);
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
                !mutedBotProjects.current.has(t.projectId) &&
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
          next.projects.filter(p => p.botId).map(p => p.id),
        );

        const isBot = (t: (typeof finished)[number]) =>
          botProjects.current.has(t.projectId) ||
          nextBotProjectIds.has(t.projectId) ||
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

    const offWorkspace = host.onWorkspaceChanged(applyWorkspace);
    const offSettings = host.onSettingsChanged(setSettings);

    return () => {
      disposed = true;
      clearBotsRetry();
      retryBootstrapRef.current = null;
      skipBootstrapRef.current = null;
      cancelAnimationFrame(frame);
      clearTimeout(fallback);
      clearTimeout(pageFallback);
      window.removeEventListener(OPEN_THREAD_EVENT, onOpen);
      window.removeEventListener(OPEN_OVERVIEW_EVENT, onProjectPage);
      window.removeEventListener(OPEN_BOARD_EVENT, onProjectPage);
      window.removeEventListener(NEW_THREAD_EVENT, cancelOpening);
      window.removeEventListener(HOST_RECONNECTED_EVENT, onReconnected);
      offEvent();
      offSession();
      offQueue();
      offKept();
      offSpend();
      offWorkspace();
      offBots();
      offSettings();
    };
  }, [dispatch, putBack, store]);

  /**
   * Sends a message. If the user stops it before a turn starts, the message is given back through `restored`; messages
   * the app wrote (with an intent) are just dropped. With `threadId` it goes to that thread, or with null to the new
   * thread's page that's shown, even if another one was opened since it was asked for, e.g. an agent commit that waited
   * for git to stage its files. Without, it goes to what the host has open. Resolves whether a turn started with it.
   * `typed` is passed only by the composer, for text the user wrote there: never for a prompt the app wrote.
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

      const ws = lastWorkspace.current;
      const page = threadId === null ? shownPage.current : null;
      const to = page ?? threadId ?? undefined;
      // The page it starts a thread from; the host's, when no thread is named.
      const from = page ?? (to || ws?.activeThreadId ? null : pageOf(ws));

      const giveBack = () => {
        if (intent) return false;
        putBack({
          text,
          files: attachments,
          draftKey: page ? pageKey(page) : threadId,
        });

        return false;
      };

      if (!intent) lastSent.current = {text, files: attachments};

      try {
        const inputs = await toAttachmentInputs(attachments);
        if (attempt.stopped) return giveBack();

        // A blank thread in the main checkout set to start in a new worktree asks the host to create it atomically on send.
        const wantFresh =
          from &&
          !intent &&
          !from.worktreeId &&
          // A thread started in a project keeps to the main checkout.
          !from.groupId &&
          freshWorktree(from.projectId, from.placement);

        const started = await host.sendMessage({
          ...(to && {to}),
          text,
          attachments: inputs,
          ...(intent ? {intent} : {}),
          ...(wantFresh ? {freshWorktree: true} : {}),
          ...(typed && !intent ? {typed: true as const} : {}),
        });

        if (started && wantFresh) {
          clearFreshWorktree(from.projectId, from.placement);
        }

        if (!started) return giveBack();

        if (!intent) {
          telemetry.track('message_sent', {
            is_new_thread: Boolean(from),
            has_attachments: attachments.length > 0,
          });
        }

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
    [dispatch, putBack],
  );

  /** The composer has taken the given-back message. */
  const clearRestored = useCallback(
    () => setGivenBack(all => all.filter(m => m !== restored)),
    [restored],
  );

  /** Puts text in the composer, ahead of anything already typed, for the user to finish and send. */
  const draft = useCallback(
    (text: string) => putBack({text, files: []}),
    [putBack],
  );

  /**
   * Queues a message for when the running turn finishes. Pass `mode: 'queue'` to always queue instead of following
   * `messageWhileRunning`. Resolves whether the host took it; one it refused is given back, as `send` does.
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
      // Reading the files can take a while, and the user may open another thread meanwhile.
      const target = threadId ?? openThread.current;

      try {
        await host.queueMessage({
          text,
          attachments: await toAttachmentInputs(attachments),
          ...(intent ? {intent} : {}),
          ...(mode ? {mode} : {}),
          ...(target ? {threadId: target} : {}),
          ...(typed && !intent ? {typed: true as const} : {}),
        });

        return true;
      } catch (err) {
        dispatch({type: 'error', text: ipcErrorMessage(err)});
        if (!intent) putBack({text, files: attachments, draftKey: target});

        return false;
      }
    },
    [dispatch, putBack],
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
  const loadEarlierEvents = useCallback(async () => {
    const threadId = openThread.current;
    const beforeSeq = earliestSeqRef.current;
    if (!threadId || beforeSeq === null || loadingEarlierRef.current) return;

    loadingEarlierRef.current = true;
    setLoadingEarlierEvents(true);

    try {
      const page = await host.getEarlierThreadEvents(threadId, beforeSeq);
      if (openThread.current !== threadId) return;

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
    } catch (err) {
      if (openThread.current === threadId)
        dispatch({type: 'error', text: ipcErrorMessage(err)});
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
    /** The new thread's page that's shown, one per place, so what's typed or opened in one worktree's page stays there. */
    blankKey,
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
