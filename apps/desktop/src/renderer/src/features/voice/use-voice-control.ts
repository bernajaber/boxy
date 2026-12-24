import type {CredentialSummary} from '@n8n-werk/protocol/host-api/types';
import {useCallback, useEffect, useRef, useState} from 'react';

import {PUSH_TO_TALK} from '@/features/vim/nav-targets';
import {local} from '@/lib/host';
import {isShortcut} from '@/lib/shortcuts';
import {telemetry} from '@/lib/telemetry';

import {
  OpenAIRealtimeClient,
  type RealtimeClientCallbacks,
} from './realtime-client';
import {executeVoiceTool} from './voice-actions';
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
  VoiceStatus,
} from './voice-types';
import {
  GeminiLiveClient,
  type VoiceRealtimeClient,
  XaiRealtimeClient,
} from './ws-realtime-clients';

const MAX_ACTION_LOGS = 4;

/** Tools that intentionally move the user's active thread/project focus within a turn. */
const NAVIGATION_ANCHOR_RESET_TOOLS = new Set([
  'switch_thread',
  'switch_project',
  'new_thread',
  'open_bot',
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
  sync: (bridge: VoiceAppBridge, snapshot: VoiceAppSnapshot) => void;
  start: () => Promise<void>;
  stop: () => void;
  toggle: () => void;
  setMode: (mode: VoiceMode) => void;
  toggleMute: () => void;
  toggleSpokenReplies: () => void;
  requestMicPermission: () => Promise<void>;
  pttStart: () => void;
  pttEnd: () => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;

  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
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

  const clientRef = useRef<VoiceRealtimeClient | null>(null);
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
  const turnAnchorRef = useRef<VoiceAppSnapshot | null>(null);
  const turnActiveRef = useRef(false);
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
        clientRef.current.updateSnapshot(snapshot);

        return;
      }

      snapshotTimerRef.current = window.setTimeout(() => {
        snapshotTimerRef.current = null;

        if (!turnActiveRef.current && snapshotRef.current) {
          lastContextKeyRef.current = getVoiceActiveContextKey(
            snapshotRef.current,
          );

          clientRef.current?.updateSnapshot(snapshotRef.current);
        }
      }, 350);
    },
    [],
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
                client.updateSnapshot(snapshotRef.current);
              }
            }
          }
        },
        onLevel: next => {
          if (!isCurrent()) return;
          emitLevel(next);
        },
        onTranscript: text => {
          if (!isCurrent()) return;
          setTranscript(text);
        },
        onAssistantText: text => {
          if (!isCurrent()) return;
          setAssistantText(text);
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
        onSpeechStart: () => {
          if (!isCurrent()) return;
          turnActiveRef.current = true;

          if (snapshotRef.current) {
            turnAnchorRef.current = snapshotRef.current;
          }
        },
        onTurnEnd: () => {
          if (!isCurrent()) return;

          if (sessionTelemetryRef.current?.gen === gen) {
            sessionTelemetryRef.current.turns += 1;
          }

          turnActiveRef.current = false;
          turnAnchorRef.current = null;

          if (snapshotRef.current && clientRef.current === client) {
            const latestKey = getVoiceActiveContextKey(snapshotRef.current);

            if (latestKey !== lastContextKeyRef.current) {
              lastContextKeyRef.current = latestKey;
              client.updateSnapshot(snapshotRef.current);
            }
          }
        },
        onClosed: () => {
          if (clientRef.current === client) {
            clientRef.current = null;
          }

          turnActiveRef.current = false;
          turnAnchorRef.current = null;

          if (!isCurrent()) return;
          finishSessionTelemetry('completed');
          setPttHeld(false);
          emitLevel(0);
          setActiveTool(null);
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

          const result = await executeVoiceTool(name, args, {
            ...activeBridge,
            getTurnSnapshot: () => turnAnchorRef.current,
            endVoiceSession: () => {
              if (!isCurrent()) return;

              if (clientRef.current === client) {
                client.disconnectAfterResponse(spokenRef.current ? 2400 : 400);
              } else {
                setTimeout(() => {
                  if (isCurrent()) stop();
                }, 150);
              }
            },
          });

          if (
            isCurrent() &&
            result.ok &&
            NAVIGATION_ANCHOR_RESET_TOOLS.has(name)
          ) {
            turnAnchorRef.current = null;
          }

          if (isCurrent()) {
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

        await client.connect({
          snapshot: snapshotRef.current,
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
  }, [emitLevel, finishSessionTelemetry, stop]);

  const toggle = useCallback(() => {
    if (!enabledRef.current) return;

    if (statusRef.current === 'idle') {
      void start();
    } else {
      stop();
    }
  }, [start, stop]);

  const setMode = useCallback((next: VoiceMode) => {
    modeRef.current = next;
    setModeState(next);
    setPttHeld(false);

    if (snapshotRef.current) {
      clientRef.current?.setMode(next, snapshotRef.current);
    }
  }, []);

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
        clientRef.current?.setSpokenReplies(next, snapshotRef.current);
      }

      return next;
    });
  }, []);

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

    if (snapshotRef.current) {
      turnAnchorRef.current = snapshotRef.current;
      turnActiveRef.current = true;
      lastContextKeyRef.current = getVoiceActiveContextKey(snapshotRef.current);
      clientRef.current.updateSnapshot(snapshotRef.current);
    }

    setPttHeld(true);
    clientRef.current.pttStart();
  }, []);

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
        snapshotRef.current,
      );
    }
  }, [prefs?.spokenReplies]);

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
      if (isShortcut('voice-toggle', e)) {
        e.preventDefault();
        toggle();

        return;
      }

      if (statusRef.current === 'idle') return;

      if (
        e.key === 'Escape' &&
        !isEditableTarget(e.target) &&
        !hasOpenModal()
      ) {
        e.preventDefault();
        stop();

        return;
      }

      if (
        isShortcut('voice-ptt', e) &&
        modeRef.current === 'ptt' &&
        !e.repeat &&
        !isEditableTarget(e.target) &&
        !hasOpenModal()
      ) {
        e.preventDefault();
        pttStart();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (
        isShortcut('voice-ptt', e) &&
        modeRef.current === 'ptt' &&
        statusRef.current !== 'idle'
      ) {
        pttEnd();
      }
    };

    const onBlur = () => {
      if (modeRef.current === 'ptt' && statusRef.current !== 'idle') {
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
    sync,
    start,
    stop,
    toggle,
    setMode,
    toggleMute,
    toggleSpokenReplies,
    requestMicPermission,
    pttStart,
    pttEnd,
  };
}
