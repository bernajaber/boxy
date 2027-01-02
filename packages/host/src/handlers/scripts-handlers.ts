import type {AppContext} from '../app-context';
import type {Handlers} from '../dispatcher';

type ScriptsHandlers = Pick<
  Handlers,
  | 'listScripts'
  | 'createScript'
  | 'updateScript'
  | 'deleteScript'
  | 'createHook'
  | 'updateHook'
  | 'deleteHook'
  | 'runScript'
  | 'stopScript'
>;

export function scriptsHandlers(ctx: AppContext): ScriptsHandlers {
  const {store, scripts} = ctx;

  return {
    listScripts(place) {
      const project = store.workspace(place.workspaceId);

      return {
        scripts: project?.scripts ?? [],
        hooks: project?.hooks ?? [],
        runs: scripts.runsForPlace(place),
        activeSetupHooks: scripts.runningCreateHooks(place.workspaceId),
      };
    },

    createScript(workspaceId, input) {
      const created = store.addWorkspaceScript(workspaceId, input);
      ctx.events.push('scriptsChanged', {workspaceId});
      ctx.telemetry?.track('workspace_script_used', {
        kind: 'script',
        action: 'created',
      });

      return created;
    },

    updateScript(workspaceId, input) {
      const updated = store.updateWorkspaceScript(workspaceId, input);
      ctx.events.push('scriptsChanged', {workspaceId});
      ctx.telemetry?.track('workspace_script_used', {
        kind: 'script',
        action: 'updated',
      });

      return updated;
    },

    deleteScript(workspaceId, scriptId) {
      store.removeWorkspaceScript(workspaceId, scriptId);
      scripts.removeItem(workspaceId, scriptId);
      ctx.telemetry?.track('workspace_script_used', {
        kind: 'script',
        action: 'deleted',
      });
    },

    createHook(workspaceId, input) {
      const created = store.addWorkspaceHook(workspaceId, input);
      ctx.events.push('scriptsChanged', {workspaceId});
      void ctx.commitWatch?.refresh();
      ctx.telemetry?.track('workspace_script_used', {
        kind: 'hook',
        action: 'created',
      });

      return created;
    },

    updateHook(workspaceId, input) {
      const updated = store.updateWorkspaceHook(workspaceId, input);
      ctx.events.push('scriptsChanged', {workspaceId});
      void ctx.commitWatch?.refresh();
      ctx.telemetry?.track('workspace_script_used', {
        kind: 'hook',
        action: 'updated',
      });

      return updated;
    },

    deleteHook(workspaceId, hookId) {
      store.removeWorkspaceHook(workspaceId, hookId);
      scripts.removeItem(workspaceId, hookId);
      void ctx.commitWatch?.refresh();
      ctx.telemetry?.track('workspace_script_used', {
        kind: 'hook',
        action: 'deleted',
      });
    },

    runScript(place, input) {
      const res = scripts.run(place, input);
      ctx.telemetry?.track('workspace_script_used', {
        kind: input.kind,
        action: 'run',
      });

      return res;
    },

    stopScript(place, input) {
      const res = scripts.stop(place, input.id);
      ctx.telemetry?.track('workspace_script_used', {
        kind: input.kind,
        action: 'stopped',
      });

      return res;
    },
  };
}
