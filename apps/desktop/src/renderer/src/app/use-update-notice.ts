import type {LocalApi, UpdateState} from '@n8n-werk/protocol/host-api/ipc';
import {useEffect} from 'react';

import {useLatest} from '@/lib/hooks';
import {showNotice} from '@/lib/notify';

/** The version whose update notice was shown, so it shows once. */
let updateOffered: string | undefined;

/**
 * A downloaded update offers a restart in a notice that stays until dismissed, once per version, so the 30-minute
 * checks don't bring a dismissed one back.
 */
export function useUpdateNotice(
  local: LocalApi | undefined,
  onReleaseNotes: () => void,
) {
  const releaseNotes = useLatest(onReleaseNotes);

  useEffect(() => {
    if (!local) return;

    const offer = (s: UpdateState) => {
      if (s.status !== 'ready' || s.next === updateOffered) return;
      updateOffered = s.next;
      showNotice({
        id: 'update-ready',
        sticky: true,
        tone: 'info',
        title: `Boxy ${s.next} is ready`,
        lines: ['Restart to install the update.'],
        actions: [
          {
            label: 'Restart',
            primary: true,
            onClick: () => void local.updateInstall(),
          },
          // The notice stays, so Restart is still there after reading them.
          {label: 'Release notes', onClick: () => releaseNotes.current()},
        ],
      });
    };

    // One that finished downloading before the app drew is offered too.
    void local.updateState().then(offer);

    return local.onUpdateChanged(offer);
  }, [local, releaseNotes]);
}
