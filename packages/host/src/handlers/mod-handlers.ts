import {randomUUID} from 'node:crypto';
import {open, writeFile} from 'node:fs/promises';
import {basename, join} from 'node:path';

import {
  MOD_BUNDLE_EXTENSION,
  MOD_BUNDLE_MAX_BYTES,
} from '@n8n-werk/protocol/host-api/mods';

import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';
import {requireDesktop} from '../env';
import type {ReadModBundle} from '../mods/mod-bundle';

type ModHandlers = Pick<
  Handlers,
  | 'modsList'
  | 'modsRefresh'
  | 'modsRetry'
  | 'modsSetEnabled'
  | 'modsSetWorkspaces'
  | 'modsApprove'
  | 'modsSetGroup'
  | 'modsSetSecrets'
  | 'modsSetSettings'
  | 'modsPromptRespond'
  | 'modsRemove'
  | 'modsSetPaused'
  | 'modsCreateGroup'
  | 'modsRenameGroup'
  | 'modsDeleteGroup'
  | 'modsSetGroupEnabled'
  | 'modsOpenFolder'
  | 'modsExport'
  | 'modsOpenImport'
  | 'modsApplyImport'
  | 'modsDiscardImport'
  | 'modsRpc'
  | 'modsUiList'
  | 'modsUiRender'
  | 'modsUiAction'
  | 'modsReportUiError'
>;

const MOD_BUNDLE_FILTER = {
  name: 'Boxy mods',
  extensions: [MOD_BUNDLE_EXTENSION],
};

const MAX_HELD_IMPORTS = 4;

function requireMods(ctx: Pick<AppContext, 'settings'>): void {
  if (!ctx.settings.featureFlag('mods')) {
    throw new Error(
      'Mods is turned off. Enable it in Settings → Feature flags.',
    );
  }
}

export function modHandlers(
  ctx: Pick<AppContext, 'mods' | 'env' | 'settings'> & {
    telemetry?: AppContext['telemetry'];
  },
): ModHandlers {
  const heldImports = new Map<string, ReadModBundle>();

  const holdImport = (bundle: ReadModBundle): string => {
    const token = randomUUID();
    heldImports.set(token, bundle);

    for (const old of heldImports.keys()) {
      if (heldImports.size <= MAX_HELD_IMPORTS) break;
      heldImports.delete(old);
    }

    return token;
  };

  return {
    modsList: () => {
      requireMods(ctx);

      return ctx.mods.view();
    },
    modsRefresh: () => {
      requireMods(ctx);

      return ctx.mods.refresh();
    },
    modsRetry: id => {
      requireMods(ctx);

      return ctx.mods.retry(id);
    },
    modsSetEnabled: ({id, enabled}) => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.setEnabled(id, enabled)).then(result => {
        ctx.telemetry?.track('mod_action', {
          action: enabled ? 'enabled' : 'disabled',
        });

        return result;
      });
    },
    modsSetWorkspaces: ({id, workspaceIds}) => {
      requireMods(ctx);

      return ctx.mods.setWorkspaces(id, workspaceIds);
    },
    modsApprove: (id, enable) => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.approve(id, enable)).then(result => {
        ctx.telemetry?.track('mod_action', {action: 'approved'});

        return result;
      });
    },
    modsSetGroup: ({id, groupId}) => {
      requireMods(ctx);

      return ctx.mods.setGroup(id, groupId);
    },
    modsSetSecrets: ({id, secrets}) => {
      requireMods(ctx);

      return ctx.mods.setSecrets(id, secrets);
    },
    modsSetSettings: ({id, workspaceId, settings}) => {
      requireMods(ctx);

      return ctx.mods.setSettings(id, settings, workspaceId);
    },
    modsPromptRespond: input => {
      requireMods(ctx);
      ctx.mods.respondPrompt(input);
    },
    modsRemove: id => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.remove(id)).then(result => {
        ctx.telemetry?.track('mod_action', {action: 'removed'});

        return result;
      });
    },
    modsSetPaused: paused => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.setPaused(paused)).then(result => {
        ctx.telemetry?.track('mod_action', {
          action: paused ? 'paused' : 'resumed',
        });

        return result;
      });
    },
    modsCreateGroup: ({name}) => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.createGroup(name)).then(result => {
        ctx.telemetry?.track('mod_action', {action: 'group_created'});

        return result;
      });
    },
    modsRenameGroup: ({id, name}) => {
      requireMods(ctx);

      return ctx.mods.renameGroup(id, name);
    },
    modsDeleteGroup: id => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.deleteGroup(id)).then(result => {
        ctx.telemetry?.track('mod_action', {action: 'group_deleted'});

        return result;
      });
    },
    modsSetGroupEnabled: ({id, enabled}) => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.setGroupEnabled(id, enabled)).then(
        result => {
          ctx.telemetry?.track('mod_action', {action: 'group_toggled'});

          return result;
        },
      );
    },
    modsOpenFolder: async id => {
      requireMods(ctx);
      const target = ctx.mods.folderPath(id);
      await ctx.env.desktop?.openPath(target);
    },
    modsExport: async ({modIds, includeSettings}) => {
      requireMods(ctx);
      const desktop = requireDesktop(ctx.env);

      if (!desktop.pickSaveFile) {
        throw new Error('Saving files needs the desktop app.');
      }

      const {bytes, defaultFileName, count} = ctx.mods.exportBundle(
        modIds,
        Boolean(includeSettings),
      );

      const path = await desktop.pickSaveFile(
        join(ctx.env.homeDir, 'Desktop', defaultFileName),
        MOD_BUNDLE_FILTER,
        count === 1 ? 'Export mod' : 'Export mods',
      );

      if (!path) return {path: null, count: 0};
      await writeFile(path, bytes);
      ctx.telemetry?.track('mod_action', {action: 'exported'});
      desktop.showItemInFolder(path);

      return {path, count};
    },
    modsOpenImport: async input => {
      requireMods(ctx);
      let bytes: Uint8Array;
      let filename: string;

      if (input?.base64) {
        bytes = new Uint8Array(Buffer.from(input.base64, 'base64'));
        filename = input.filename ?? `mods.${MOD_BUNDLE_EXTENSION}`;
      } else {
        const desktop = requireDesktop(ctx.env);

        if (!desktop.pickOpenFile) {
          throw new Error('Opening files needs the desktop app.');
        }

        const picked = await desktop.pickOpenFile(
          MOD_BUNDLE_FILTER,
          'Import mods',
        );

        if (!picked) return null;
        const fh = await open(picked, 'r');

        try {
          const st = await fh.stat();

          if (st.size > MOD_BUNDLE_MAX_BYTES) {
            throw new Error('This mod file is too large (25 MB maximum).');
          }

          const limit = MOD_BUNDLE_MAX_BYTES + 1;
          const buf = Buffer.allocUnsafe(Math.min(st.size + 1, limit));
          let offset = 0;

          while (offset < buf.byteLength) {
            const {bytesRead} = await fh.read(
              buf,
              offset,
              buf.byteLength - offset,
              offset,
            );

            if (bytesRead === 0) break;
            offset += bytesRead;
          }

          if (offset > MOD_BUNDLE_MAX_BYTES) {
            throw new Error('This mod file is too large (25 MB maximum).');
          }

          bytes = new Uint8Array(buf.buffer, buf.byteOffset, offset);
        } finally {
          await fh.close();
        }

        filename = basename(picked);
      }

      const {bundle, preview} = ctx.mods.inspectBundle(bytes, filename);
      const token = holdImport(bundle);

      return {token, ...preview};
    },
    modsApplyImport: async ({token, items}) => {
      requireMods(ctx);
      const bundle = heldImports.get(token);

      if (!bundle) {
        throw new Error(
          'This import session has expired. Open the file again.',
        );
      }

      const result = await ctx.mods.applyBundle(bundle, items);
      heldImports.delete(token);
      ctx.telemetry?.track('mod_action', {action: 'imported'});

      return result;
    },
    modsDiscardImport: token => {
      requireMods(ctx);
      heldImports.delete(token);
    },
    modsRpc: ({id, method, payload, workspaceId}) => {
      requireMods(ctx);

      return Promise.resolve(
        ctx.mods.callRpc(id, method, payload, workspaceId),
      ).then(result => {
        ctx.telemetry?.track('mod_action', {action: 'rpc'});

        return result;
      });
    },
    modsUiList: () => {
      requireMods(ctx);

      return ctx.mods.uiSnapshot();
    },
    modsUiRender: input => {
      requireMods(ctx);

      return ctx.mods.renderUi(input);
    },
    modsUiAction: input => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.runUiAction(input)).then(result => {
        ctx.telemetry?.track('mod_action', {action: 'ui_action'});

        return result;
      });
    },
    modsReportUiError: ({id, message}) => {
      requireMods(ctx);
      ctx.mods.recordUiError(id, message);
    },
  };
}
