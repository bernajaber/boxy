import type {
  ModNotifyTone,
  ModPromptRequest,
  ModPromptResponseInput,
  ModUiEffect,
} from '@n8n-werk/protocol/host-api/mods';
import {useCallback, useEffect, useRef, useState} from 'react';

import {host} from '@/lib/host';
import {dismissNotice, type NoticeTone, showNotice} from '@/lib/notify';

const TONE_MAP: Record<ModNotifyTone, NoticeTone> = {
  info: 'info',
  done: 'done',
  warn: 'warning',
  error: 'error',
};

export interface ModUiEffectsHandlers {
  openThread: (threadId: string) => void;
  openFile: (path: string, line?: number) => void;
  openModPanel: (modId: string, panelId: string) => void;
  openModRail: (modId: string, pageId: string) => void;
}

/**
 * Listens for one-shot UI effects (notifications, navigation) and interactive prompt requests
 * (confirm, pick, prompt) emitted by active host mods.
 */
export function useModUiEffects(handlers: ModUiEffectsHandlers): {
  activePrompt: ModPromptRequest | null;
  respondPrompt: (response: ModPromptResponseInput) => void;
} {
  const handlersRef = useRef(handlers);
  useEffect(() => {
    handlersRef.current = handlers;
  });

  const [promptQueue, setPromptQueue] = useState<ModPromptRequest[]>([]);

  useEffect(() => {
    const offEffect = host.onModUiEffect((effect: ModUiEffect) => {
      if (effect.kind === 'notify') {
        const noticeId = effect.id
          ? `mod:${effect.modId}:${effect.id}`
          : undefined;

        const action = effect.action;
        showNotice({
          ...(noticeId ? {id: noticeId} : {}),
          tone: TONE_MAP[effect.tone] ?? 'info',
          title: effect.title,
          ...(effect.detail ? {lines: [effect.detail]} : {}),
          ...(effect.durationMs ? {duration: effect.durationMs} : {}),
          ...(action
            ? {
                actions: [
                  {
                    label: action.label,
                    primary: true,
                    onClick: () => {
                      if (noticeId) dismissNotice(noticeId);
                      void host
                        .modsRpc({
                          id: effect.modId,
                          method: action.rpcMethod,
                          payload: action.rpcPayload,
                        })
                        .catch((err: unknown) => {
                          showNotice({
                            tone: 'error',
                            title: `${effect.modName}: action failed`,
                            lines: [
                              err instanceof Error ? err.message : String(err),
                            ],
                          });
                        });
                    },
                  },
                ],
              }
            : {}),
        });

        return;
      }

      if (effect.kind === 'open-thread') {
        handlersRef.current.openThread(effect.threadId);

        return;
      }

      if (effect.kind === 'open-file') {
        handlersRef.current.openFile(effect.path, effect.line);

        return;
      }

      if (effect.kind === 'open-panel') {
        handlersRef.current.openModPanel(effect.modId, effect.panelId);

        return;
      }

      if (effect.kind === 'open-rail') {
        handlersRef.current.openModRail(effect.modId, effect.pageId);

        return;
      }

      if (effect.kind === 'dismiss-prompt') {
        setPromptQueue(prev =>
          prev.filter(item => item.requestId !== effect.requestId),
        );
      }
    });

    const offPrompt = host.onModPromptRequest((request: ModPromptRequest) => {
      setPromptQueue(prev => [...prev, request]);
    });

    return () => {
      offEffect();
      offPrompt();
    };
  }, []);

  const respondPrompt = useCallback((response: ModPromptResponseInput) => {
    setPromptQueue(prev =>
      prev.filter(item => item.requestId !== response.requestId),
    );

    void host.modsPromptRespond(response).catch(() => {});
  }, []);

  return {
    activePrompt: promptQueue[0] ?? null,
    respondPrompt,
  };
}
