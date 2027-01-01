import type {Bot, BotsView} from '@n8n-werk/protocol/host-api/bots';
import type {Workspace} from '@n8n-werk/protocol/host-api/types';
import {useEffect, useMemo, useState} from 'react';

import {host, HOST_RECONNECTED_EVENT} from '@/lib/host';

import {collectBotProjectIds} from './bot-project-ids';

const BOTS_RETRY_DELAYS_MS = [500, 1500, 3000, 5000] as const;

/** Every bot, kept current as the host pushes changes, with bounded startup retry and reconnect recovery. */
export function useBots(): BotsView | null {
  const [view, setView] = useState<BotsView | null>(null);

  useEffect(() => {
    let live = true;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const clearRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const load = () => {
      clearRetry();

      void host
        .listBots()
        .then(v => {
          if (!live) return;
          attempt = 0;
          setView(v);
        })
        .catch((err: unknown) => {
          console.error(err);
          if (!live) return;
          const delay = BOTS_RETRY_DELAYS_MS[attempt];

          if (delay !== undefined) {
            attempt++;
            retryTimer = setTimeout(() => {
              retryTimer = null;
              if (live) load();
            }, delay);
          }
        });
    };

    const refresh = () => {
      attempt = 0;
      load();
    };

    refresh();
    const off = host.onBotsChanged(refresh);
    window.addEventListener(HOST_RECONNECTED_EVENT, refresh);

    return () => {
      live = false;
      clearRetry();
      off();
      window.removeEventListener(HOST_RECONNECTED_EVENT, refresh);
    };
  }, []);

  return view;
}

const LAST_BOT_KEY = 'rokura.lastBot';

/** Notes the bot whose conversation was opened, so Bots comes back to it. */
export function rememberBot(id: string): void {
  try {
    localStorage.setItem(LAST_BOT_KEY, id);
  } catch {
    // Without storage Bots opens on the first bot.
  }
}

/** The bot Bots opens on: the one last opened, else the first, never `except` (e.g. one just deleted). Null when there are none. */
export function lastBot(view: BotsView | null, except?: string): Bot | null {
  const bots = (view?.bots ?? []).filter(b => b.id !== except);
  let id: string | null = null;

  try {
    id = localStorage.getItem(LAST_BOT_KEY);
  } catch {
    // Falls back to the first bot.
  }

  return bots.find(b => b.id === id) ?? bots[0] ?? null;
}

/** The projects that are bots' places, which project lists leave out. Stable while bots and projects don't change. */
export function useBotProjectIds(
  view: BotsView | null,
  projects?: readonly Pick<Workspace, 'id' | 'botId'>[],
): ReadonlySet<string> {
  return useMemo(() => collectBotProjectIds(view, projects), [view, projects]);
}
