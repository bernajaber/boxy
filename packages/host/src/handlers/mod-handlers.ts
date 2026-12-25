import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';

type ModHandlers = Pick<
  Handlers,
  | 'modsList'
  | 'modsRefresh'
  | 'modsRetry'
  | 'modsSetEnabled'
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
  | 'modsRpc'
  | 'modsUiList'
  | 'modsUiRender'
  | 'modsUiAction'
  | 'modsReportUiError'
>;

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
    modsSetSettings: ({id, settings}) => {
      requireMods(ctx);

      return ctx.mods.setSettings(id, settings);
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
    modsRpc: ({id, method, payload}) => {
      requireMods(ctx);

      return Promise.resolve(ctx.mods.callRpc(id, method, payload)).then(
        result => {
          ctx.telemetry?.track('mod_action', {action: 'rpc'});

          return result;
        },
      );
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
