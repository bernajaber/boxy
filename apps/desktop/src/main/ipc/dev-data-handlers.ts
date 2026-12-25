import type {Handlers} from '@n8n-werk/host';
import {app, nativeTheme, shell} from 'electron';

import {DataInUseError, DevData} from '../dev-data';

type DevHandlers = Pick<
  Handlers,
  'devData' | 'devDataUse' | 'devDataDelete' | 'devDataReveal' | 'devAppearance'
>;

function devOnly(): never {
  throw new Error('Only available in the dev build.');
}

/** `restart` tears the app's state down and builds it again on the folder `userData` now points at. */
export function devDataHandlers(
  dev: DevData,
  restart: () => Promise<void>,
): DevHandlers {
  if (!DevData.enabled) {
    return {
      devData: devOnly,
      devDataUse: devOnly,
      devDataDelete: devOnly,
      devDataReveal: devOnly,
      devAppearance(mode) {
        nativeTheme.themeSource = mode;
      },
    };
  }

  return {
    devData: () => dev.state(),
    async devDataUse(id) {
      if (id === 'stable') {
        // A manual takeover: only for this session, and only while the stable app is closed.
        try {
          dev.useStable(true);
          await restart();
        } catch (error) {
          dev.useStable(false);
          // restart only refuses before it stops anything, when the folder is locked.
          throw error instanceof DataInUseError
            ? new Error('Quit the stable app first: it has its data open.')
            : error;
        }

        return;
      }

      if (id === 'fresh') dev.createFresh();
      else if (id === 'clone-stable') dev.cloneFromStable();
      else dev.select(id);
      await restart();
    },
    async devDataDelete(id) {
      // The database in use is open: move back to dev's own, and delete it once the stores let go.
      if (id === dev.active && !dev.state().onStable) {
        dev.select(null);
        await restart();
      }

      dev.remove(id);

      return dev.state();
    },
    devDataReveal() {
      void shell.openPath(app.getPath('userData'));
    },
    devAppearance(mode) {
      nativeTheme.themeSource = mode;
    },
  };
}
