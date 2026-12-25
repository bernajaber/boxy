import {fail, ok, toolFromDef, type Tool, type ToolImage} from '@n8n-werk/core';
import {
  ModRenderContext,
  type ModUiSnapshot,
  type ModsView,
  type ModView,
} from '@n8n-werk/protocol/host-api/mods';
import {checkView} from '@n8n-werk/protocol/host-api/views';
import {z} from 'zod';

import {PAGE_CHECK_SCRIPT, type PageInspector} from '../canvas/canvas-check';
import type {ModManager} from './mod-manager';

export const MODS_TOOL = 'werk_mods';
const MAX_RPC_OUTPUT_CHARS = 64_000;
const TRUNCATED_PREVIEW_CHARS = 4_000;
const MAX_CHECK_TEXT_CHARS = 1_500;

const ModIdField = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .optional();

const ModToolInput = z.object({
  action: z
    .enum([
      'list',
      'reload',
      'enable',
      'disable',
      'rpc',
      'logs',
      'check',
      'open',
    ])
    .describe(
      'list: show the user mods folder path and all installed mods with their status and errors. reload: rescan disk and hot-reload changed, errored, or named mods on demand. enable/disable: turn a mod on or off by id. rpc: invoke a mod RPC method to test it. logs: read recent ctx.log entries and HTML slot UI errors. check: render and verify a mod panel or rail page (validating ViewSpec or inspecting staged HTML + screenshot). open: navigate the app window to a mod rail page or panel.',
    ),
  id: ModIdField.describe(
    'Mod id (required for enable, disable, rpc, check, open; optional filter for list, reload, logs).',
  ),
  method: z
    .string()
    .max(80)
    .optional()
    .describe('rpc: registered RPC method name on the mod.'),
  payload: z.unknown().optional().describe('rpc: optional JSON payload.'),
  kind: z
    .enum(['panel', 'rail'])
    .optional()
    .describe(
      'check/open: slot kind (defaults to rail if registered, else panel).',
    ),
  slotId: z
    .string()
    .max(80)
    .optional()
    .describe(
      'check/open: specific panel or rail page id (defaults to the first registered slot).',
    ),
  context: ModRenderContext.optional().describe(
    'check: optional render context ({threadId, projectId, workspacePath, branch}).',
  ),
  capture: z
    .boolean()
    .optional()
    .describe('check: capture a PNG screenshot for HTML slots (default true).'),
  limit: z
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .describe('logs: maximum number of recent entries to return (default 50).'),
  clear: z
    .boolean()
    .optional()
    .describe('logs: clear returned log buffer after reading.'),
});

const BotModToolInput = z.object({
  action: z
    .enum(['list', 'rpc'])
    .describe(
      'list: show installed mods with their status and available RPC methods. rpc: invoke a registered RPC method on an active mod.',
    ),
  id: ModIdField.describe(
    'Mod id (required for rpc; optional filter for list).',
  ),
  method: z
    .string()
    .max(80)
    .optional()
    .describe('rpc: registered RPC method name on the mod.'),
  payload: z.unknown().optional().describe('rpc: optional JSON payload.'),
});

type Input = z.infer<typeof ModToolInput>;

export interface ModAppToolOptions {
  /** Bot conversations may only list mods and invoke registered RPC methods, not reload or toggle mods. */
  bot?: boolean;
  /** Draws a staged HTML slot out of sight to check for JS errors, broken assets, and capture a screenshot. */
  inspect?: PageInspector;
}

function formatMod(mod: ModView, ui: ModUiSnapshot): string {
  const panels = ui.panels
    .filter(p => p.modId === mod.id)
    .map(p => `${p.title} (${p.id})`);

  const railPages = ui.railPages
    .filter(p => p.modId === mod.id)
    .map(p => `${p.title} (${p.id})`);

  const commands = ui.commands
    .filter(c => c.modId === mod.id)
    .map(c => c.title);

  const pills = ui.statusPills
    .filter(p => p.modId === mod.id)
    .map(p => `${p.slot}:${p.label}`);

  const banners = ui.composerBanners
    .filter(b => b.modId === mod.id)
    .map(b => b.text);

  const parts = [
    `- ${mod.id} (${mod.name}) [${mod.scope}, ${mod.status}]`,
    `  folder: ${mod.folderPath}`,
  ];

  if (mod.error) parts.push(`  error: ${mod.error}`);
  if (mod.rpcMethods.length) parts.push(`  rpc: ${mod.rpcMethods.join(', ')}`);
  if (mod.tools.length)
    parts.push(`  tools (namespace mod:${mod.id}): ${mod.tools.join(', ')}`);
  const uiParts: string[] = [];
  if (panels.length) uiParts.push(`panels=${panels.join(', ')}`);
  if (railPages.length) uiParts.push(`rail=${railPages.join(', ')}`);
  if (commands.length) uiParts.push(`commands=${commands.join(', ')}`);
  if (pills.length) uiParts.push(`pills=${pills.join(', ')}`);
  if (banners.length) uiParts.push(`banners=${banners.join(', ')}`);
  if (uiParts.length) parts.push(`  ui: ${uiParts.join(' | ')}`);
  const missingSecrets = mod.secrets
    .filter(s => s.required && !s.isSet)
    .map(s => s.key);

  if (missingSecrets.length) {
    parts.push(
      `  missing required secrets: ${missingSecrets.join(', ')} (user sets these in Settings → Mods)`,
    );
  }

  return parts.join('\n');
}

function formatList(
  view: ModsView,
  ui: ModUiSnapshot,
  filterId?: string,
): string {
  const header = [
    `User mods folder: ${view.userDir}`,
    ...(view.paused
      ? ['Note: All mods are currently paused in Settings → Mods.']
      : []),
  ];

  const mods = filterId ? view.mods.filter(m => m.id === filterId) : view.mods;

  if (filterId && mods.length === 0) {
    return `${header.join('\n')}\n\nNo mod with id "${filterId}" found.`;
  }

  if (mods.length === 0) {
    return `${header.join('\n')}\n\nNo mods installed yet.`;
  }

  return `${header.join('\n')}\n\n${mods.map(m => formatMod(m, ui)).join('\n')}`;
}

function resolveCheckSlot(
  ui: ModUiSnapshot,
  modId: string,
  kind?: 'panel' | 'rail',
  slotId?: string,
): {kind: 'panel' | 'rail'; slotId: string; title: string} | {error: string} {
  const rails = ui.railPages.filter(p => p.modId === modId);
  const panels = ui.panels.filter(p => p.modId === modId);

  if (kind === 'rail') {
    const match = slotId ? rails.find(r => r.id === slotId) : rails[0];

    if (!match) {
      return {
        error: slotId
          ? `Mod "${modId}" has no rail page "${slotId}".`
          : `Mod "${modId}" registers no rail pages.`,
      };
    }

    return {kind: 'rail', slotId: match.id, title: match.title};
  }

  if (kind === 'panel') {
    const match = slotId ? panels.find(p => p.id === slotId) : panels[0];

    if (!match) {
      return {
        error: slotId
          ? `Mod "${modId}" has no panel "${slotId}".`
          : `Mod "${modId}" registers no panels.`,
      };
    }

    return {kind: 'panel', slotId: match.id, title: match.title};
  }

  if (slotId) {
    const r = rails.find(x => x.id === slotId);
    if (r) return {kind: 'rail', slotId: r.id, title: r.title};
    const p = panels.find(x => x.id === slotId);
    if (p) return {kind: 'panel', slotId: p.id, title: p.title};

    return {error: `Mod "${modId}" has no panel or rail page "${slotId}".`};
  }

  if (rails[0])
    return {kind: 'rail', slotId: rails[0].id, title: rails[0].title};
  if (panels[0])
    return {kind: 'panel', slotId: panels[0].id, title: panels[0].title};

  return {error: `Mod "${modId}" registers no panels or rail pages.`};
}

/**
 * On-demand tool for the agent to inspect, reload, toggle, debug, check, open, and smoke-test mods
 * without needing a background file watcher.
 */
export function modAppTool(mods: ModManager, opts?: ModAppToolOptions): Tool {
  const bot = Boolean(opts?.bot);

  return toolFromDef({
    description: bot
      ? 'List installed Boxy mods and invoke their registered RPC methods.'
      : 'Inspect, reload on demand, enable/disable, test, check UI, open, and read logs of Boxy mods. Call list to find the user mods folder path; call reload right after creating or editing a mod; call check to verify a panel/rail page and capture a screenshot; call logs to inspect ctx.log output and iframe errors.',
    schema: (bot ? BotModToolInput : ModToolInput) as typeof ModToolInput,
    approval: async (input: Input, {policy}) => {
      if (
        input.action === 'list' ||
        input.action === 'rpc' ||
        input.action === 'logs' ||
        input.action === 'check' ||
        input.action === 'open'
      ) {
        return null;
      }

      if (bot) {
        return {
          decision: 'deny',
          action: {kind: 'mcp', server: 'werk', tool: MODS_TOOL, input},
          refusal:
            'Bots may only list mods and invoke mod RPC methods; they cannot reload, enable, or disable mods.',
        };
      }

      if (policy === 'read-only') {
        return {
          decision: 'deny',
          action: {kind: 'mcp', server: 'werk', tool: MODS_TOOL, input},
          refusal:
            'The "read-only" policy does not allow reloading, enabling, or disabling mods.',
        };
      }

      if (policy === 'ask') {
        return {
          decision: 'ask',
          action: {
            kind: 'mcp',
            server: 'werk',
            tool: MODS_TOOL,
            input,
            summary: `${input.action} mod${input.id ? ` "${input.id}"` : 's'}`,
          },
        };
      }

      return null;
    },
    run: async (input: Input) => {
      try {
        if (bot && input.action !== 'list' && input.action !== 'rpc') {
          return fail(
            'Bots may only list mods and invoke mod RPC methods; they cannot reload, enable, or disable mods.',
          );
        }

        if (input.action === 'list') {
          const view = mods.view();
          const ui = mods.uiSnapshot();
          const target = input.id
            ? view.mods.find(m => m.id === input.id)
            : undefined;

          const summary = input.id
            ? target
              ? `${target.id}: ${target.status}`
              : `${input.id}: not found`
            : `${view.mods.length} mod${view.mods.length === 1 ? '' : 's'}`;

          return ok(formatList(view, ui, input.id), summary);
        }

        if (input.action === 'reload') {
          const view = await mods.refresh(
            input.id ? {forceIds: [input.id]} : undefined,
          );

          const ui = mods.uiSnapshot();
          const target = input.id
            ? view.mods.find(m => m.id === input.id)
            : undefined;

          const summary = target
            ? `${target.id}: ${target.status}`
            : `reloaded ${view.mods.length} mod${view.mods.length === 1 ? '' : 's'}`;

          return ok(formatList(view, ui, input.id), summary);
        }

        if (input.action === 'enable' || input.action === 'disable') {
          if (!input.id) return fail(`${input.action} requires a mod id.`);
          const before = mods.view().mods.find(m => m.id === input.id);
          if (!before)
            return fail(
              `Mod "${input.id}" was not found. Call reload first if you just created it.`,
            );

          if (input.action === 'enable' && !before.approved) {
            return fail(
              `Mod "${input.id}" is a workspace mod waiting for user approval. Ask the user to review and approve it in Settings → Mods.`,
            );
          }

          const view = await mods.setEnabled(
            input.id,
            input.action === 'enable',
          );

          const after = view.mods.find(m => m.id === input.id);
          const ui = mods.uiSnapshot();

          return ok(
            formatList(view, ui, input.id),
            `${input.id}: ${after?.status ?? input.action}`,
          );
        }

        if (input.action === 'logs') {
          const entries = mods.getLogs(input.id, {
            limit: input.limit,
            clear: input.clear,
          });

          if (entries.length === 0) {
            return ok(
              input.id
                ? `No logs recorded for mod "${input.id}".`
                : 'No mod logs recorded yet.',
              `0 log entries`,
            );
          }

          const formatted = entries
            .map(
              e =>
                `[${new Date(e.at).toISOString()}] [${e.source}] [${e.level.toUpperCase()}]${input.id ? '' : ` [${e.modId}]`} ${e.message}`,
            )
            .join('\n');

          return ok(
            formatted,
            `${entries.length} log entr${entries.length === 1 ? 'y' : 'ies'}`,
          );
        }

        if (input.action === 'open') {
          if (!input.id) return fail('open requires a mod id.');
          const opened = mods.openSlot(input.id, {
            kind: input.kind,
            slotId: input.slotId,
          });

          return ok(
            `Opened ${opened.kind} "${opened.title}" (${opened.slotId}) for mod "${input.id}".`,
            `opened ${input.id}/${opened.slotId}`,
          );
        }

        if (input.action === 'check') {
          if (!input.id) return fail('check requires a mod id.');
          const view = mods.view();

          if (view.paused) {
            return fail('All mods are currently paused in Settings → Mods.');
          }

          const target = view.mods.find(m => m.id === input.id);

          if (!target) {
            return fail(
              `Mod "${input.id}" was not found. Call action "list" to see installed mods.`,
            );
          }

          if (target.status !== 'active') {
            return fail(
              `Mod "${input.id}" is not active (${target.status}${target.error ? `: ${target.error}` : ''}).`,
            );
          }

          const ui = mods.uiSnapshot();
          const slot = resolveCheckSlot(ui, input.id, input.kind, input.slotId);
          if ('error' in slot) return fail(slot.error);

          const rendered = await mods.renderUi(
            {
              modId: input.id,
              kind: slot.kind,
              slotId: slot.slotId,
              context: input.context,
            },
            {diagnostic: true},
          );

          if (rendered.kind === 'view') {
            const check = checkView(rendered.view.spec);
            const lines = [
              `Checked ${slot.kind} "${slot.title}" (${slot.slotId}) [ViewSpec]`,
              `Status: ${check.ok ? 'OK' : 'Problems found'}`,
            ];

            if (!check.ok && check.problems.length) {
              lines.push('Problems:');
              for (const p of check.problems) lines.push(`- ${p}`);
            }

            return ok(
              lines.join('\n'),
              `${input.id}/${slot.slotId}: ${check.ok ? 'view ok' : `${check.problems.length} view problem(s)`}`,
            );
          }

          const lines = [
            `Checked ${slot.kind} "${slot.title}" (${slot.slotId}) [HTML, ${rendered.html.length} bytes]`,
          ];

          const images: ToolImage[] = [];

          if (opts?.inspect && rendered.url) {
            const inspection = await opts
              .inspect({
                url: rendered.url,
                width: slot.kind === 'panel' ? 420 : 1200,
                script: PAGE_CHECK_SCRIPT,
                capture: input.capture ?? true,
              })
              .catch(() => null);

            if (inspection) {
              const hasProblems =
                inspection.errors.length > 0 || inspection.issues.length > 0;

              lines.push(`Status: ${hasProblems ? 'Problems found' : 'OK'}`);

              if (inspection.errors.length) {
                lines.push('JS errors:');
                for (const err of inspection.errors) lines.push(`- ${err}`);
              }

              if (inspection.issues.length) {
                lines.push('Issues:');
                for (const issue of inspection.issues) lines.push(`- ${issue}`);
              }

              const text = inspection.text?.trim();

              if (text) {
                lines.push(
                  `Rendered text:\n${text.length > MAX_CHECK_TEXT_CHARS ? `${text.slice(0, MAX_CHECK_TEXT_CHARS)}…` : text}`,
                );
              }

              if (inspection.screenshot) {
                images.push({
                  data: inspection.screenshot,
                  mediaType: 'image/png',
                });
              }
            } else {
              lines.push(
                'Status: HTML rendered (visual inspection unavailable in this environment).',
              );
            }
          } else {
            lines.push(
              'Status: HTML rendered (visual inspection unavailable in this environment).',
            );
          }

          return {
            ok: true,
            output: lines.join('\n'),
            summary: `checked ${input.id}/${slot.slotId}`,
            ...(images.length ? {images} : {}),
          };
        }

        if (input.action === 'rpc') {
          if (!input.id) return fail('rpc requires a mod id.');
          if (!input.method) return fail('rpc requires a method name.');
          const view = mods.view();

          if (view.paused) {
            return fail('All mods are currently paused in Settings → Mods.');
          }

          const target = view.mods.find(m => m.id === input.id);

          if (!target) {
            return fail(
              `Mod "${input.id}" was not found. Call action "list" to see installed mods.`,
            );
          }

          if (target.status !== 'active') {
            if (target.status === 'disabled') {
              return fail(`Mod "${input.id}" is disabled.`);
            }

            if (target.status === 'needs-review') {
              return fail(
                `Mod "${input.id}" is a workspace mod waiting for user approval in Settings → Mods.`,
              );
            }

            return fail(
              `Mod "${input.id}" is not active (${target.status}${target.error ? `: ${target.error}` : ''}).`,
            );
          }

          if (!target.rpcMethods.includes(input.method)) {
            return fail(
              `Mod "${input.id}" has no RPC method "${input.method}".${
                target.rpcMethods.length
                  ? ` Available: ${target.rpcMethods.join(', ')}.`
                  : ' This mod registers no RPC methods.'
              }`,
            );
          }

          const value = await mods.callRpc(
            input.id,
            input.method,
            input.payload,
          );

          const serialized =
            value === undefined
              ? 'undefined'
              : (JSON.stringify(value, null, 2) ?? 'undefined');

          const output =
            serialized.length > MAX_RPC_OUTPUT_CHARS
              ? JSON.stringify(
                  {
                    truncated: true,
                    totalChars: serialized.length,
                    maxChars: MAX_RPC_OUTPUT_CHARS,
                    preview: serialized.slice(0, TRUNCATED_PREVIEW_CHARS),
                  },
                  null,
                  2,
                )
              : serialized;

          return ok(output, `${input.id}.${input.method}()`);
        }

        return fail('Unknown action.');
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    },
  });
}
