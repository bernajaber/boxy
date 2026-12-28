import type {LocalApi, UpdateState} from '@n8n-werk/protocol/host-api/ipc';
import {useEffect, useState} from 'react';

import {useLatest} from '@/lib/hooks';
import {dismissNotice, showNotice} from '@/lib/notify';
import {restartOffer, restartProgress} from '@/lib/restart-copy';
import {watchRunningWork} from '@/lib/running-work';
import {telemetry} from '@/lib/telemetry';

import {type UpdateBadge, updateBadge} from './update-label';

const NOTICE = 'update-ready';

/** The version whose update notice was shown, so it shows once. */
let updateOffered: string | undefined;

/**
 * A downloaded update offers a restart in a notice that stays until dismissed, once per version, so the 30-minute
 * checks don't bring a dismissed one back. While agents work it offers to wait for them or restart anyway. A restart
 * that waits for agents takes the notice over, to follow it or call it off; dismissed, it only comes back for the last
 * seconds before the restart.
 */
export function useUpdateNotice(
  local: LocalApi | undefined,
  onReleaseNotes: () => void,
): UpdateBadge | null {
  const [badge, setBadge] = useState<UpdateBadge | null>(null);
  const releaseNotes = useLatest(onReleaseNotes);

  useEffect(() => {
    if (!local) return;

    /** What the notice showed of the waiting restart; undefined when there's none. */
    let following: 'waiting' | 'soon' | undefined;
    let hidden = false;
    let gone = false;
    /** Set while the offer shows: its buttons depend on whether agents are working. */
    let stopWatching: (() => void) | undefined;

    const endOffer = () => {
      stopWatching?.();
      stopWatching = undefined;
    };

    const showOffer = (version: string | undefined) => {
      endOffer();
      let shown: string | undefined;
      stopWatching = watchRunningWork(local, work => {
        const {summary, nowDetail, canWait} = restartOffer(work);
        const key = summary + nowDetail;
        if (key === shown) return;
        shown = key;
        showNotice({
          id: NOTICE,
          sticky: true,
          tone: 'info',
          title: `Boxy ${version} is ready`,
          lines: [summary],
          actions: [
            {
              label: canWait ? 'Restart when done' : 'Restart',
              primary: true,
              // Waits too if an agent started a moment ago.
              onClick: () => void local.updateInstall('idle', 'notice'),
              menu: canWait
                ? [
                    {
                      label: 'Restart now',
                      detail: nowDetail,
                      onClick: () => void local.updateInstall('now', 'notice'),
                    },
                  ]
                : undefined,
            },
            // The notice stays, so Restart is still there after reading them.
            {
              label: 'Release notes',
              quiet: true,
              onClick: () => releaseNotes.current(),
            },
          ],
          onDismiss: () => {
            endOffer();

            if (version) {
              telemetry.track('update_notice_dismissed', {version});
            }
          },
        });
      });
    };

    const follow = (restart: NonNullable<UpdateState['restart']>) => {
      const phase = restart.at === undefined ? 'waiting' : 'soon';
      if (phase !== following && (phase === 'soon' || !following))
        hidden = false;
      following = phase;
      if (hidden) return;
      const {title, detail} = restartProgress(restart);
      showNotice({
        id: NOTICE,
        sticky: true,
        tone: 'busy',
        title,
        lines: detail ? [detail] : [],
        actions: [
          {
            label: 'Restart now',
            onClick: () => void local.updateInstall('now', 'notice'),
          },
          phase === 'soon'
            ? {
                label: 'Dismiss',
                quiet: true,
                onClick: () => {
                  hidden = true;
                  dismissNotice(NOTICE);
                },
              }
            : {
                label: 'Cancel',
                quiet: true,
                onClick: () => void local.updateCancelRestart(),
              },
        ],
        onDismiss: () => {
          hidden = true;
        },
      });
    };

    const offer = (s: UpdateState) => {
      if (gone) return;
      setBadge(updateBadge(s));

      if (s.restart) {
        endOffer();
        // Asked for from Settings before the offer was drawn, or for a version that a newer one replaced.
        updateOffered = s.next;
        follow(s.restart);

        return;
      }

      if (following) {
        following = undefined;
        // Called off: the offer comes back in its place, unless the user had closed the notice.
        if (s.status === 'ready' && !hidden) updateOffered = undefined;
        else dismissNotice(NOTICE);
      }

      if (s.status !== 'ready' || s.next === updateOffered) return;
      updateOffered = s.next;
      showOffer(s.next);
    };

    // One that finished downloading before the app drew is offered too.
    void local.updateState().then(offer);

    const off = local.onUpdateChanged(offer);

    return () => {
      gone = true;
      off();
      // Still offered: whoever takes over keeps its buttons current.
      if (stopWatching) updateOffered = undefined;
      endOffer();
    };
  }, [local, releaseNotes]);

  return local ? badge : null;
}
