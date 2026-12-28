import type {CredentialSummary} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useRef, useState} from 'react';

import {PUSH_TO_TALK} from '@/features/vim/nav-targets';
import {local} from '@/lib/host';
import {isShortcut} from '@/lib/shortcuts';
import {isShortcutsCaptureActive} from '@/lib/shortcuts-capture';
import {telemetry} from '@/lib/telemetry';

import {
  OpenAIRealtimeClient,
  type RealtimeClientCallbacks,
} from './realtime-client';
import {executeVoiceTool} from './voice-actions';
import {
  shouldHandleVoiceEscape,
  shouldHandleVoicePttDown,
} from './voice-keyboard';
import {
  resolveVoiceModel,
  resolveVoiceName,
  type VoiceProviderId,
} from './voice-models';
import {describeVoiceToolCall, getVoiceActiveContextKey} from './voice-tools';
import type {
  VoiceActionLog,
  VoiceAppBridge,
  VoiceAppSnapshot,
  VoiceMode,
  VoiceSessionTurn,
  VoiceStatus,
} from './voice-types';
import {
  GeminiLiveClient,
  type VoiceRealtimeClient,
  XaiRealtimeClient,
} from './ws-realtime-clients';

const MAX_ACTION_LOGS = 4;
const MAX_VOICE_TURNS = 8;

/** Tools that intentionally move the user's active thread/project focus within a turn. */
const NAVIGATION_ANCHOR_RESET_TOOLS = new Set([
  'switch_thread',
  'switch_project',
  'new_thread',
  'open_bot',
  'navigate_view',
]);

export interface VoiceControlState {
  active: boolean;
  status: VoiceStatus;
  mode: VoiceMode;
  pttHeld: boolean;
  muted: boolean;
  spokenReplies: boolean;
  /** Static fallback level (used by previews); live sessions push updates via subscribeLevel to avoid re-rendering App. */
  level: number;
  subscribeLevel?: (listener: (level: number) => void) => () => void;
  model: string | null;
  providerName?: string;
  transcript: string;
  assistantText: string;
  activeTool: string | null;
  actions: VoiceActionLog[];
  error: string | null;
  micDenied: boolean;
  needsRestart: boolean;
  sync: (bridge: VoiceAppBridge, snapshot: VoiceAppSnapshot) => void;
  start: () => Promise<void>;
  stop: () => void;
  restart: () => void;
  toggle: () => void;
  setMode: (mode: VoiceMode) => void;
  toggleMute: () => void;
  toggleSpokenReplies: () => void;
  requestMicPermission: () => Promise<void>;
  pttStart: () => void;
  pttEnd: () => void;
}

function hasOpenModal(): boolean {
  return Boolean(
    document.querySelector(
      '[role="dialog"], [role="alertdialog"], [data-slot="dialog-content"]',
    ),
  );
}

export interface VoiceControlPrefs {
  modelId?: string | null;
  voiceName?: string | null;
  spokenReplies?: boolean;
  inputMode?: 'live' | 'ptt';
  credentials?: readonly CredentialSummary[];
  availableProviders?: readonly VoiceProviderId[];
  onPrefsChange?: (patch: {
    inputMode?: 'live' | 'ptt';
    spokenReplies?: boolean;
  }) => void;
}

export function useVoiceControl(
  enabled = true,
  prefs?: VoiceControlPrefs,
): VoiceControlState {
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [mode, setModeState] = useState<VoiceMode>(
    prefs?.inputMode === 'ptt' ? 'ptt' : 'vad',
  );

  const [pttHeld, setPttHeld] = useState(false);
  const [muted, setMuted] = useState(false);
  const [spokenReplies, setSpokenReplies] = useState(
    prefs?.spokenReplies ?? false,
  );

  const [model, setModel] = useState<string | null>(null);
  const [transcript, setTranscript] = useState('');
  const [assistantText, setAssistantText] = useState('');
  const [activeTool, setActiveTool] = useState<string | null>(null);
  const [actions, setActions] = useState<VoiceActionLog[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [micDenied, setMicDenied] = useState(false);
  const [sessionVoiceKey, setSessionVoiceKey] = useState<string | null>(null);

  const clientRef = useRef<VoiceRealtimeClient | null>(null);
  const pttEngagedRef = useRef(false);
  const startingRef = useRef(false);
  const sessionGenRef = useRef(0);
  const sessionTelemetryRef = useRef<{
    gen: number;
    provider: VoiceProviderId;
    model: string;
    inputMode: VoiceMode;
    spokenReplies: boolean;
    startedAt: number | null;
    turns: number;
    toolCalls: number;
    ended: boolean;
  } | null>(null);

  const finishSessionTelemetry = useCallback(
    (outcome: 'completed' | 'error' | 'mic_denied') => {
      const s = sessionTelemetryRef.current;
      if (!s || s.ended) return;
      s.ended = true;
      sessionTelemetryRef.current = null;
      telemetry.track('voice_session_ended', {
        provider: s.provider,
        model: s.model,
        input_mode: s.inputMode,
        spoken_replies: s.spokenReplies,
        duration_ms: s.startedAt ? Math.max(0, Date.now() - s.startedAt) : 0,
        turn_count: s.turns,
        tool_call_count: s.toolCalls,
        outcome,
      });
    },
    [],
  );

  const prefsRef = useRef(prefs);
  const bridgeRef = useRef<VoiceAppBridge | null>(null);
  const snapshotRef = useRef<VoiceAppSnapshot | null>(null);
  const syncWaitersRef = useRef<Array<() => void>>([]);
  const turnAnchorRef = useRef<VoiceAppSnapshot | null>(null);
  const turnActiveRef = useRef(false);
  type TrackedVoiceTurn = VoiceSessionTurn & {itemId?: string};
  const voiceTurnsRef = useRef<TrackedVoiceTurn[]>([]);
  const currentTurnRef = useRef<TrackedVoiceTurn | null>(null);

  const withVoiceTurns = useCallback(
    (snapshot: VoiceAppSnapshot): VoiceAppSnapshot =>
      voiceTurnsRef.current.length > 0
        ? {
            ...snapshot,
            recentVoiceTurns: voiceTurnsRef.current.map(
              ({itemId: _itemId, ...turn}) => turn,
            ),
          }
        : snapshot,
    [],
  );

  const commitCurrentVoiceTurn = useCallback((): boolean => {
    const turn = currentTurnRef.current;
    currentTurnRef.current = null;
    if (!turn) return false;

    const req = turn.userRequest.trim();
    const reply = turn.assistantReply?.trim();
    if (!req && turn.actions.length === 0 && !reply && !turn.itemId)
      return false;
    const clippedReply =
      reply && reply.length > 180 ? `${reply.slice(0, 179)}…` : reply;

    voiceTurnsRef.current = [
      ...voiceTurnsRef.current,
      {
        userRequest: req || '(voice request)',
        actions: turn.actions,
        ...(clippedReply ? {assistantReply: clippedReply} : {}),
        ...(turn.itemId ? {itemId: turn.itemId} : {}),
      },
    ].slice(-MAX_VOICE_TURNS);

    return true;
  }, []);

  const snapshotTimerRef = useRef<number | null>(null);
  const lastContextKeyRef = useRef<string | null>(null);
  const modeRef = useRef(mode);
  const mutedRef = useRef(muted);
  const spokenRef = useRef(spokenReplies);
  const statusRef = useRef(status);
  const enabledRef = useRef(enabled);
  const levelListenersRef = useRef(new Set<(level: number) => void>());

  const emitLevel = useCallback((next: number) => {
    for (const listener of levelListenersRef.current) {
      listener(next);
    }
  }, []);

  const subscribeLevel = useCallback((listener: (level: number) => void) => {
    levelListenersRef.current.add(listener);

    return () => {
      levelListenersRef.current.delete(listener);
    };
  }, []);

  useEffect(() => {
    prefsRef.current = prefs;
    modeRef.current = mode;
    mutedRef.current = muted;
    spokenRef.current = spokenReplies;
    statusRef.current = status;
    enabledRef.current = enabled;
  }, [prefs, mode, muted, spokenReplies, status, enabled]);

  const sync = useCallback(
    (bridge: VoiceAppBridge, snapshot: VoiceAppSnapshot) => {
      bridgeRef.current = bridge;
      snapshotRef.current = snapshot;

      if (syncWaitersRef.current.length > 0) {
        const waiters = syncWaitersRef.current;
        syncWaitersRef.current = [];
        for (const resolve of waiters) resolve();
      }

      const contextKey = getVoiceActiveContextKey(snapshot);
      const contextChanged = contextKey !== lastContextKeyRef.current;

      if (
        !clientRef.current ||
        statusRef.current === 'idle' ||
        statusRef.current === 'connecting'
      ) {
        return;
      }

      if (snapshotTimerRef.current !== null) {
        window.clearTimeout(snapshotTimerRef.current);
        snapshotTimerRef.current = null;
      }

      // While a voice utterance/turn is in flight, keep the model anchored to the
      // context where the user started speaking; flush live updates once the turn ends.
      if (turnActiveRef.current) {
        return;
      }

      // Push active-context changes (tab, page/view, thread, project, approval) immediately
      // so the voice agent stays aligned when the user speaks right after switching focus.
      if (contextChanged) {
        lastContextKeyRef.current = contextKey;
        clientRef.current.updateSnapshot(withVoiceTurns(snapshot));

        return;
      }

      snapshotTimerRef.current = window.setTimeout(() => {
        snapshotTimerRef.current = null;

        if (!turnActiveRef.current && snapshotRef.current) {
          lastContextKeyRef.current = getVoiceActiveContextKey(
            snapshotRef.current,
          );

          clientRef.current?.updateSnapshot(
            withVoiceTurns(snapshotRef.current),
          );
        }
      }, 350);
    },
    [withVoiceTurns],
  );

  const stop = useCallback(() => {
    finishSessionTelemetry('completed');
    sessionGenRef.current += 1;
    startingRef.current = false;

    if (snapshotTimerRef.current !== null) {
      window.clearTimeout(snapshotTimerRef.current);
      snapshotTimerRef.current = null;
    }

    turnActiveRef.current = false;
    turnAnchorRef.current = null;
    voiceTurnsRef.current = [];
    currentTurnRef.current = null;
    const c = clientRef.current;
    clientRef.current = null;
    if (c) c.disconnect();
    statusRef.current = 'idle';
    mutedRef.current = false;
    setStatus('idle');
    setPttHeld(false);
    setMuted(false);
    emitLevel(0);
    setActiveTool(null);
    pttEngagedRef.current = false;
    setSessionVoiceKey(null);
    setError(null);
    setMicDenied(false);
  }, [emitLevel, finishSessionTelemetry]);

  const start = useCallback(async () => {
    if (
      !enabledRef.current ||
      startingRef.current ||
      clientRef.current ||
      !snapshotRef.current ||
      !bridgeRef.current
    ) {
      return;
    }

    startingRef.current = true;
    const gen = ++sessionGenRef.current;
    setError(null);
    setMicDenied(false);
    setTranscript('');
    setAssistantText('');
    setActiveTool(null);
    setActions([]);
    voiceTurnsRef.current = [];
    currentTurnRef.current = null;
    statusRef.current = 'connecting';
    setStatus('connecting');

    const initialMode: VoiceMode =
      prefsRef.current?.inputMode === 'ptt' ? 'ptt' : 'vad';

    const initialSpoken = prefsRef.current?.spokenReplies ?? false;
    const resolvedModel = resolveVoiceModel(
      prefsRef.current?.modelId,
      prefsRef.current?.credentials ?? [],
      prefsRef.current?.availableProviders,
    );

    sessionTelemetryRef.current = {
      gen,
      provider: resolvedModel.providerId,
      model: resolvedModel.apiModel,
      inputMode: initialMode,
      spokenReplies: initialSpoken,
      startedAt: null,
      turns: 0,
      toolCalls: 0,
      ended: false,
    };

    try {
      const desktop = local();

      if (desktop) {
        try {
          const mic = await desktop.voiceMicStatus();
          if (sessionGenRef.current !== gen) return;

          if (mic === 'not-determined') {
            const asked = await desktop.voiceRequestMicPermission();
            if (sessionGenRef.current !== gen) return;

            if (asked !== 'granted') {
              setMicDenied(true);
              statusRef.current = 'error';
              setStatus('error');
              setError('Microphone permission is required for voice control.');
              finishSessionTelemetry('mic_denied');

              return;
            }
          } else if (mic === 'denied' || mic === 'restricted') {
            setMicDenied(true);
            statusRef.current = 'error';
            setStatus('error');
            setError(
              'Microphone access is blocked in System Settings → Privacy & Security → Microphone.',
            );

            finishSessionTelemetry('mic_denied');

            return;
          }
        } catch {
          // Fall through to getUserMedia if desktop check fails.
        }
      }

      if (sessionGenRef.current !== gen || !snapshotRef.current) return;

      setModeState(initialMode);
      setSpokenReplies(initialSpoken);
      setMuted(false);
      modeRef.current = initialMode;
      spokenRef.current = initialSpoken;
      mutedRef.current = false;

      const resolvedVoice = resolveVoiceName(
        resolvedModel.providerId,
        prefsRef.current?.voiceName,
      );

      const isCurrent = () => sessionGenRef.current === gen;

      const callbacks: RealtimeClientCallbacks = {
        onStatus: next => {
          if (!isCurrent()) return;
          const prev = statusRef.current;
          statusRef.current = next;
          setStatus(next);

          // Flush any active-context changes that happened while the session was connecting.
          if (
            prev === 'connecting' &&
            next === 'listening' &&
            clientRef.current === client
          ) {
            const s = sessionTelemetryRef.current;

            if (s && s.gen === gen && s.startedAt === null) {
              s.startedAt = Date.now();
              telemetry.track('voice_session_started', {
                provider: s.provider,
                model: s.model,
                input_mode: s.inputMode,
                spoken_replies: s.spokenReplies,
              });
            }

            if (snapshotRef.current) {
              const latestKey = getVoiceActiveContextKey(snapshotRef.current);

              if (latestKey !== lastContextKeyRef.current) {
                lastContextKeyRef.current = latestKey;
                client.updateSnapshot(withVoiceTurns(snapshotRef.current));
              }
            }
          }
        },
        onLevel: next => {
          if (!isCurrent()) return;
          emitLevel(next);
        },
        onTranscript: (text, final, itemId) => {
          if (!isCurrent()) return;
          setTranscript(text);
          const trimmed = text.trim();
          if (!trimmed) return;

          // First: if this transcript carries a provider itemId that belongs to an
          // already-committed turn, update that turn directly even if a new turn has
          // already started (e.g. a second push-to-talk press before Turn 1's transcript lands).
          if (itemId) {
            const committedIdx = voiceTurnsRef.current.findIndex(
              t => t.itemId === itemId,
            );

            if (committedIdx !== -1) {
              if (
                final ||
                voiceTurnsRef.current[committedIdx]!.userRequest ===
                  '(voice request)'
              ) {
                const nextTurns = [...voiceTurnsRef.current];
                nextTurns[committedIdx] = {
                  ...nextTurns[committedIdx]!,
                  userRequest: trimmed,
                };

                voiceTurnsRef.current = nextTurns;

                if (
                  !turnActiveRef.current &&
                  snapshotRef.current &&
                  clientRef.current === client
                ) {
                  client.updateSnapshot(withVoiceTurns(snapshotRef.current));
                }
              }

              return;
            }
          }

          if (
            currentTurnRef.current &&
            (!itemId ||
              !currentTurnRef.current.itemId ||
              currentTurnRef.current.itemId === itemId)
          ) {
            currentTurnRef.current.userRequest = trimmed;

            if (itemId && !currentTurnRef.current.itemId) {
              currentTurnRef.current.itemId = itemId;
            }
          } else if (final && !itemId && voiceTurnsRef.current.length > 0) {
            // Provider without itemIds (e.g. Gemini Live): only patch the immediately
            // preceding turn if it also had no itemId and is still a placeholder.
            const lastIdx = voiceTurnsRef.current.length - 1;
            const last = voiceTurnsRef.current[lastIdx];

            if (
              last &&
              !last.itemId &&
              last.userRequest === '(voice request)'
            ) {
              const nextTurns = [...voiceTurnsRef.current];
              nextTurns[lastIdx] = {
                ...last,
                userRequest: trimmed,
              };

              voiceTurnsRef.current = nextTurns;

              if (
                !turnActiveRef.current &&
                snapshotRef.current &&
                clientRef.current === client
              ) {
                client.updateSnapshot(withVoiceTurns(snapshotRef.current));
              }
            }
          }
        },
        onAssistantText: text => {
          if (!isCurrent()) return;
          setAssistantText(text);
          const trimmed = text.trim();
          if (!trimmed) return;

          if (currentTurnRef.current) {
            currentTurnRef.current.assistantReply = trimmed;
          } else if (voiceTurnsRef.current.length > 0) {
            const last =
              voiceTurnsRef.current[voiceTurnsRef.current.length - 1]!;

            if (!last.assistantReply) {
              const clipped =
                trimmed.length > 180 ? `${trimmed.slice(0, 179)}…` : trimmed;

              voiceTurnsRef.current = [
                ...voiceTurnsRef.current.slice(0, -1),
                {...last, assistantReply: clipped},
              ];
            }
          }
        },
        onModel: m => {
          if (!isCurrent()) return;

          if (sessionTelemetryRef.current?.gen === gen) {
            sessionTelemetryRef.current.model = m;
          }

          setModel(m);
        },
        onError: msg => {
          if (!isCurrent()) return;
          const isMicError = /permission|notallowederror|microphone/i.test(msg);

          if (isMicError) {
            setMicDenied(true);
          }

          setError(msg);
          statusRef.current = 'error';
          setStatus('error');
          finishSessionTelemetry(isMicError ? 'mic_denied' : 'error');
        },
        onSpeechStart: itemId => {
          if (!isCurrent()) return;
          commitCurrentVoiceTurn();
          turnActiveRef.current = true;
          currentTurnRef.current = {
            userRequest: '',
            actions: [],
            ...(itemId ? {itemId} : {}),
          };

          if (snapshotRef.current) {
            turnAnchorRef.current = snapshotRef.current;
          }
        },
        onInputItemCommitted: itemId => {
          if (!isCurrent() || !itemId) return;

          // If a cancelled previous reply fired onTurnEnd while the user was speaking,
          // this turn's placeholder may already have been saved in voiceTurnsRef under
          // the same itemId. Resume it instead of splitting request and results across
          // two entries.
          if (!currentTurnRef.current) {
            const existingIdx = voiceTurnsRef.current.findIndex(
              t => t.itemId === itemId,
            );

            if (existingIdx !== -1) {
              const nextTurns = [...voiceTurnsRef.current];
              const [resumed] = nextTurns.splice(existingIdx, 1);
              voiceTurnsRef.current = nextTurns;

              if (resumed) {
                currentTurnRef.current = {
                  ...resumed,
                  userRequest:
                    resumed.userRequest === '(voice request)'
                      ? ''
                      : resumed.userRequest,
                };

                return;
              }
            }

            currentTurnRef.current = {userRequest: '', actions: [], itemId};
          } else if (!currentTurnRef.current.itemId) {
            currentTurnRef.current.itemId = itemId;
          }
        },
        onTurnEnd: () => {
          if (!isCurrent()) return;

          if (sessionTelemetryRef.current?.gen === gen) {
            sessionTelemetryRef.current.turns += 1;
          }

          turnActiveRef.current = false;
          turnAnchorRef.current = null;
          const committed = commitCurrentVoiceTurn();

          if (snapshotRef.current && clientRef.current === client) {
            const latestKey = getVoiceActiveContextKey(snapshotRef.current);

            if (committed || latestKey !== lastContextKeyRef.current) {
              lastContextKeyRef.current = latestKey;
              client.updateSnapshot(withVoiceTurns(snapshotRef.current));
            }
          }
        },
        onClosed: () => {
          if (clientRef.current === client) {
            clientRef.current = null;
          }

          turnActiveRef.current = false;
          turnAnchorRef.current = null;
          pttEngagedRef.current = false;

          if (!isCurrent()) return;
          const unexpectedDrop =
            statusRef.current !== 'idle' && statusRef.current !== 'error';

          setPttHeld(false);
          emitLevel(0);
          setActiveTool(null);

          if (unexpectedDrop) {
            finishSessionTelemetry('error');
            setError('Voice connection closed unexpectedly.');
            statusRef.current = 'error';
            setStatus('error');
          } else {
            finishSessionTelemetry('completed');
          }
        },
        onToolStart: (name, args) => {
          if (!isCurrent()) return;
          setActiveTool(describeVoiceToolCall(name, args));
        },
        onToolEnd: () => {
          if (!isCurrent()) return;
          setActiveTool(null);
        },
        onToolCall: async (name, args) => {
          if (!isCurrent()) {
            return {ok: false, summary: 'Voice session ended'};
          }

          const activeBridge = bridgeRef.current;

          if (!activeBridge) {
            return {ok: false, summary: 'Boxy is not ready'};
          }

          if (sessionTelemetryRef.current?.gen === gen) {
            sessionTelemetryRef.current.toolCalls += 1;
          }

          const endVoiceSession = () => {
            if (!isCurrent()) return;

            if (clientRef.current === client) {
              client.disconnectAfterResponse(spokenRef.current ? 2400 : 400);
            } else {
              setTimeout(() => {
                if (isCurrent()) stop();
              }, 150);
            }
          };

          const waitForSync = () =>
            new Promise<void>(resolve => {
              let settled = false;

              const done = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve();
              };

              const timer = setTimeout(done, 50);
              syncWaitersRef.current.push(done);
            });

          // Delegate dynamically to bridgeRef.current so multi-step scripts always see
          // freshly committed navigation/overlay state after earlier steps run.
          const liveBridge = new Proxy(activeBridge, {
            get(_target, prop, receiver) {
              if (prop === 'getTurnSnapshot') {
                return () => turnAnchorRef.current;
              }

              if (prop === 'endVoiceSession') {
                return endVoiceSession;
              }

              if (prop === 'waitForSync') {
                return waitForSync;
              }

              const current = bridgeRef.current ?? activeBridge;
              const value = Reflect.get(current, prop, receiver);

              return typeof value === 'function' ? value.bind(current) : value;
            },
          });

          const result = await executeVoiceTool(name, args, liveBridge);

          if (
            isCurrent() &&
            result.ok &&
            (NAVIGATION_ANCHOR_RESET_TOOLS.has(name) ||
              (name === 'run_app_script' &&
                Boolean(
                  (result.data as {navigated?: boolean} | undefined)?.navigated,
                )))
          ) {
            turnAnchorRef.current = null;
          }

          if (isCurrent()) {
            if (!currentTurnRef.current) {
              currentTurnRef.current = {userRequest: '', actions: []};
            }

            currentTurnRef.current.actions.push({
              tool: name,
              summary: result.summary,
              ok: result.ok,
            });

            setActions(prev => [
              {
                id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                tool: name,
                summary: result.summary,
                detail: result.detail,
                ok: result.ok,
                at: Date.now(),
              },
              ...prev.slice(0, MAX_ACTION_LOGS - 1),
            ]);
          }

          return result;
        },
      };

      const client: VoiceRealtimeClient =
        resolvedModel.providerId === 'google'
          ? new GeminiLiveClient(callbacks)
          : resolvedModel.providerId === 'xai'
            ? new XaiRealtimeClient(callbacks)
            : new OpenAIRealtimeClient(callbacks);

      clientRef.current = client;

      try {
        // For OpenAI, only pin a model when the user explicitly saved one so the host
        // can fall back across available realtime models and reuse its working-model cache.
        const connectModel =
          resolvedModel.providerId === 'openai' && !prefsRef.current?.modelId
            ? undefined
            : resolvedModel.apiModel;

        lastContextKeyRef.current = getVoiceActiveContextKey(
          snapshotRef.current,
        );

        setSessionVoiceKey(`${resolvedModel.id}:${resolvedVoice.value}`);
        await client.connect({
          snapshot: withVoiceTurns(snapshotRef.current),
          mode: modeRef.current,
          spokenReplies: spokenRef.current,
          model: connectModel,
          voice: resolvedVoice.value,
        });
      } catch {
        if (clientRef.current === client) clientRef.current = null;
        finishSessionTelemetry('error');
      }
    } finally {
      if (sessionGenRef.current === gen) {
        startingRef.current = false;
      }
    }
  }, [
    commitCurrentVoiceTurn,
    emitLevel,
    finishSessionTelemetry,
    stop,
    withVoiceTurns,
  ]);

  const toggle = useCallback(() => {
    if (!enabledRef.current) return;

    if (statusRef.current === 'idle') {
      void start();
    } else {
      stop();
    }
  }, [start, stop]);

  const restart = useCallback(() => {
    stop();
    void start();
  }, [start, stop]);

  const setMode = useCallback(
    (next: VoiceMode) => {
      modeRef.current = next;
      setModeState(next);
      pttEngagedRef.current = false;
      setPttHeld(false);

      if (snapshotRef.current) {
        clientRef.current?.setMode(next, withVoiceTurns(snapshotRef.current));
      }

      prefsRef.current?.onPrefsChange?.({
        inputMode: next === 'ptt' ? 'ptt' : 'live',
      });
    },
    [withVoiceTurns],
  );

  const toggleMute = useCallback(() => {
    setMuted(prev => {
      const next = !prev;
      mutedRef.current = next;
      if (next) setPttHeld(false);
      clientRef.current?.setMuted(next);

      return next;
    });
  }, []);

  const toggleSpokenReplies = useCallback(() => {
    setSpokenReplies(prev => {
      const next = !prev;
      spokenRef.current = next;

      if (snapshotRef.current) {
        clientRef.current?.setSpokenReplies(
          next,
          withVoiceTurns(snapshotRef.current),
        );
      }

      prefsRef.current?.onPrefsChange?.({spokenReplies: next});

      return next;
    });
  }, [withVoiceTurns]);

  const requestMicPermission = useCallback(async () => {
    const desktop = local();

    if (!desktop) {
      setMicDenied(false);
      setError(null);
      void start();

      return;
    }

    const statusAfter = await desktop.voiceRequestMicPermission();

    if (statusAfter === 'granted') {
      setMicDenied(false);
      setError(null);
      void start();
    }
  }, [start]);

  const pttStart = useCallback(() => {
    if (modeRef.current !== 'ptt' || mutedRef.current || !clientRef.current)
      return;

    if (snapshotTimerRef.current !== null) {
      window.clearTimeout(snapshotTimerRef.current);
      snapshotTimerRef.current = null;
    }

    commitCurrentVoiceTurn();

    if (snapshotRef.current) {
      turnAnchorRef.current = snapshotRef.current;
      turnActiveRef.current = true;
      currentTurnRef.current = {userRequest: '', actions: []};
      lastContextKeyRef.current = getVoiceActiveContextKey(snapshotRef.current);
      clientRef.current.updateSnapshot(withVoiceTurns(snapshotRef.current));
    }

    setPttHeld(true);
    clientRef.current.pttStart();
  }, [commitCurrentVoiceTurn, withVoiceTurns]);

  const pttEnd = useCallback(() => {
    if (modeRef.current !== 'ptt' || !clientRef.current) return;
    setPttHeld(false);
    clientRef.current.pttEnd();
  }, []);

  // Keep active voice sessions in sync when Spoken replies is toggled in Settings.
  useEffect(() => {
    if (prefs?.spokenReplies === undefined) return;
    if (spokenRef.current === prefs.spokenReplies) return;
    spokenRef.current = prefs.spokenReplies;
    setSpokenReplies(prefs.spokenReplies);

    if (snapshotRef.current) {
      clientRef.current?.setSpokenReplies(
        prefs.spokenReplies,
        withVoiceTurns(snapshotRef.current),
      );
    }
  }, [prefs?.spokenReplies, withVoiceTurns]);

  // Keep active voice sessions in sync when Input mode (Live vs PTT) changes in Settings.
  useEffect(() => {
    if (prefs?.inputMode === undefined) return;
    const next: VoiceMode = prefs.inputMode === 'ptt' ? 'ptt' : 'vad';
    if (modeRef.current === next) return;
    modeRef.current = next;
    setModeState(next);
    pttEngagedRef.current = false;
    setPttHeld(false);

    if (snapshotRef.current) {
      clientRef.current?.setMode(next, withVoiceTurns(snapshotRef.current));
    }
  }, [prefs?.inputMode, withVoiceTurns]);

  // Stop any active session immediately when the feature flag is turned off.
  useEffect(() => {
    if (!enabled && statusRef.current !== 'idle') {
      stop();
    }
  }, [enabled, stop]);

  // Global shortcut pushed from Electron main (Cmd+Shift+Space).
  useEffect(() => {
    if (!enabled) return;
    const desktop = local();
    if (!desktop) return;

    return desktop.onVoiceToggle(() => {
      toggle();
    });
  }, [enabled, toggle]);

  // Says on the page's root when Space talks, so Vim mode leaves it alone rather than reading it as the Space menu.
  const pushToTalk = enabled && mode === 'ptt' && status !== 'idle';

  useEffect(() => {
    if (!pushToTalk) return;
    document.documentElement.toggleAttribute(PUSH_TO_TALK, true);

    return () => {
      document.documentElement.toggleAttribute(PUSH_TO_TALK, false);
    };
  }, [pushToTalk]);

  // In-app shortcuts: Cmd+Shift+V toggles voice; Esc closes when active (unless a modal is open);
  // Space holds PTT when in PTT mode; window blur releases PTT so Space never gets stuck.
  useEffect(() => {
    if (!enabled) return;

    const onKeyDown = (e: KeyboardEvent) => {
      const capturingShortcut = isShortcutsCaptureActive();

      if (isShortcut('voice-toggle', e)) {
        if (capturingShortcut) return;
        e.preventDefault();
        toggle();

        return;
      }

      if (statusRef.current === 'idle') return;

      const guardCtx = {
        target: e.target,
        defaultPrevented: e.defaultPrevented,
        hasModal: hasOpenModal(),
        capturingShortcut,
      };

      if (e.key === 'Escape' && shouldHandleVoiceEscape(guardCtx)) {
        e.preventDefault();
        stop();

        return;
      }

      if (
        isShortcut('voice-ptt', e) &&
        modeRef.current === 'ptt' &&
        shouldHandleVoicePttDown({...guardCtx, repeat: e.repeat})
      ) {
        e.preventDefault();
        pttEngagedRef.current = true;
        pttStart();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (
        isShortcut('voice-ptt', e) &&
        pttEngagedRef.current &&
        modeRef.current === 'ptt' &&
        statusRef.current !== 'idle'
      ) {
        pttEngagedRef.current = false;
        pttEnd();
      }
    };

    const onBlur = () => {
      if (pttEngagedRef.current && statusRef.current !== 'idle') {
        pttEngagedRef.current = false;
        pttEnd();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [enabled, toggle, stop, pttStart, pttEnd]);

  // Clean up on unmount.
  useEffect(() => {
    return () => {
      finishSessionTelemetry('completed');
      sessionGenRef.current += 1;

      if (snapshotTimerRef.current !== null) {
        window.clearTimeout(snapshotTimerRef.current);
      }

      clientRef.current?.disconnect();
      clientRef.current = null;
    };
  }, [finishSessionTelemetry]);

  const resolvedModel = resolveVoiceModel(
    prefs?.modelId,
    prefs?.credentials ?? [],
    prefs?.availableProviders,
  );

  const resolvedVoice = resolveVoiceName(
    resolvedModel.providerId,
    prefs?.voiceName,
  );

  const currentVoiceKey = `${resolvedModel.id}:${resolvedVoice.value}`;
  const needsRestart =
    status !== 'idle' &&
    status !== 'error' &&
    sessionVoiceKey !== null &&
    sessionVoiceKey !== currentVoiceKey;

  return {
    active: status !== 'idle',
    status,
    mode,
    pttHeld,
    muted,
    spokenReplies,
    level: 0,
    subscribeLevel,
    model,
    providerName: resolvedModel.providerName,
    transcript,
    assistantText,
    activeTool,
    actions,
    error,
    micDenied,
    needsRestart,
    sync,
    start,
    stop,
    restart,
    toggle,
    setMode,
    toggleMute,
    toggleSpokenReplies,
    requestMicPermission,
    pttStart,
    pttEnd,
  };
}
