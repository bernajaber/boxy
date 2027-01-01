import {decideMcp, fail, ok, toolFromDef, type Tool} from '@n8n-werk/core';
import {
  type PaneCommand,
  PaneEdge,
  type PaneOpenTarget,
  type ThreadUiLayout,
} from '@n8n-werk/protocol/host-api/panes';
import {z} from 'zod';

import type {ActiveModArtifact} from './layout-context';

const TargetSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('file'),
    path: z
      .string()
      .min(1)
      .max(2000)
      .describe('Workspace-relative file path to open.'),
    line: z
      .number()
      .int()
      .min(1)
      .max(1_000_000)
      .optional()
      .describe('Optional 1-based line number to reveal.'),
  }),
  z.object({
    kind: z.literal('artifact'),
    group: z
      .string()
      .min(1)
      .max(200)
      .describe(
        'Artifact group name (from show_page or show_code_guide; defaults to its title when group was omitted).',
      ),
    version: z
      .number()
      .int()
      .min(1)
      .max(10_000)
      .nullable()
      .optional()
      .describe('Optional version number, or null to follow the newest.'),
    page: z
      .number()
      .int()
      .min(0)
      .max(50)
      .optional()
      .describe('Optional 0-based page index for multi-page previews.'),
  }),
  z.object({
    kind: z.literal('browser'),
    url: z
      .string()
      .min(1)
      .max(4000)
      .optional()
      .describe('Optional URL to open in the browser tab.'),
  }),
  z.object({
    kind: z.literal('mod'),
    modId: z.string().min(1).max(80).describe('Active mod ID.'),
    artifactId: z
      .string()
      .min(1)
      .max(80)
      .describe('Artifact slot ID registered by that mod.'),
    title: z.string().max(200).optional(),
    instanceKey: z.string().max(120).optional(),
    params: z.record(z.string(), z.unknown()).optional(),
  }),
]);

const PaneToolInput = z.object({
  action: z
    .enum(['open', 'move', 'close'])
    .describe(
      'open: open a file, saved artifact, browser tab, or active mod artifact into a pane. move: move an existing tab to another pane or split it out. close: close an open tab (closing the last tab in a pane collapses that pane).',
    ),
  target: TargetSchema.optional().describe('open: what to open.'),
  tab_id: z
    .string()
    .min(1)
    .max(300)
    .optional()
    .describe(
      'move/close: exact tab ID from # Workspace layout (e.g. "browser:...", "file:...", "artifact:...").',
    ),
  pane: z
    .string()
    .min(1)
    .max(40)
    .optional()
    .describe(
      'open/move: target pane ID from # Workspace layout (e.g. "p2"). When paired with split, creates a new pane beside that pane; without split, places the tab inside that pane. Omit both to reuse an existing pane to the right of chat or split right of chat.',
    ),
  split: PaneEdge.optional().describe(
    'open/move: create a new split pane on this edge (right, left, top, bottom) of `pane` (or of the chat pane when `pane` is omitted).',
  ),
  keep_open: z
    .boolean()
    .optional()
    .describe(
      'open: whether to keep the tab open after this turn ends (default true). Set false for temporary working tabs; any tab the user interacts with stays open regardless.',
    ),
  focus: z
    .boolean()
    .optional()
    .describe(
      'open: whether to move keyboard focus to the opened tab (default false, keeping focus in the chat composer).',
    ),
});

interface PaneCommandResult {
  ok: boolean;
  error?: string;
}

export interface PaneAppToolOptions {
  threadId: string;
  getLayout: () => ThreadUiLayout | undefined;
  modsEnabled: boolean | (() => boolean);
  getActiveModArtifacts: () => ActiveModArtifact[];
  emitCommand: (
    command: PaneCommand,
  ) => Promise<PaneCommandResult> | PaneCommandResult;
  markAgentAction: () => void;
}

export function paneAppTool(opts: PaneAppToolOptions): Tool {
  return toolFromDef({
    description:
      'Open, move, or close tabs in the thread split panes. Check # Workspace layout for pane IDs, tab IDs, sidebar states, and available width before choosing whether to target an existing pane or split a new one. Do not auto-open show_page/show_code_guide cards or edited files unless it is genuinely helpful to the user or they asked for it.',
    schema: PaneToolInput,
    approval: async (input, {policy, parentPolicy}) => {
      if (
        input.action === 'open' &&
        input.target?.kind === 'browser' &&
        input.target.url
      ) {
        return {
          decision: decideMcp(policy, true, parentPolicy),
          readOnly: true,
          action: {
            kind: 'mcp',
            server: 'browser',
            tool: 'browser_open',
            input: {url: input.target.url},
          },
        };
      }

      if (input.action === 'close' && input.tab_id) {
        const layout = opts.getLayout();
        const tab = layout?.panes
          .flatMap(p => p.tabs)
          .find(t => t.id === input.tab_id);

        if (tab?.kind === 'terminal') {
          return {
            decision: decideMcp(policy, false, parentPolicy),
            readOnly: false,
            action: {
              kind: 'mcp',
              server: 'werk',
              tool: 'werk_panes',
              input,
            },
          };
        }
      }

      return null;
    },
    run: async input => {
      const layout = opts.getLayout();

      if (
        input.pane &&
        layout &&
        !layout.panes.some(p => p.id === input.pane)
      ) {
        const valid = layout.panes.map(p => p.id).join(', ');

        return fail(
          `Pane "${input.pane}" does not exist. Current pane IDs: ${valid || 'none'}.`,
        );
      }

      if (input.split && layout && !layout.canSplit) {
        return fail(
          `Cannot split panes right now (thread area is ${layout.threadWidth}px or mobile). Open in an existing pane or omit split.`,
        );
      }

      if (input.action === 'open') {
        if (!input.target) {
          return fail('action "open" requires `target`.');
        }

        const target: PaneOpenTarget = input.target;

        if (target.kind === 'mod') {
          const enabled =
            typeof opts.modsEnabled === 'function'
              ? opts.modsEnabled()
              : opts.modsEnabled;

          if (!enabled) {
            return fail('Mods are not enabled in this workspace.');
          }

          const active = opts.getActiveModArtifacts();
          const match = active.find(
            a => a.modId === target.modId && a.id === target.artifactId,
          );

          if (!match) {
            const avail = active.length
              ? active.map(a => `${a.modId}/${a.id}`).join(', ')
              : 'none';

            return fail(
              `Mod artifact "${target.modId}/${target.artifactId}" is not active or enabled for this workspace. Available: ${avail}.`,
            );
          }
        }

        opts.markAgentAction();
        const ack = await opts.emitCommand({
          action: 'open',
          threadId: opts.threadId,
          target,
          ...(input.pane ? {pane: input.pane} : {}),
          ...(input.split ? {split: input.split} : {}),
          ...(input.keep_open !== undefined ? {keepOpen: input.keep_open} : {}),
          ...(input.focus !== undefined ? {focus: input.focus} : {}),
        });

        if (!ack.ok) {
          return fail(ack.error ?? `Could not open ${target.kind} tab.`);
        }

        const where = input.split
          ? `in a new pane split ${input.split} of ${input.pane ?? 'chat'}`
          : input.pane
            ? `in pane ${input.pane}`
            : 'beside chat';

        const msg = `Opened ${target.kind} ${where}${input.keep_open === false ? ' (temporary; closes when turn ends unless touched)' : ''}.`;

        return ok(msg, msg);
      }

      if (!input.tab_id) {
        return fail(`action "${input.action}" requires \`tab_id\`.`);
      }

      if (input.action === 'close' && input.tab_id === 'chat') {
        return fail('Cannot close the chat tab.');
      }

      if (layout) {
        const allTabs = layout.panes.flatMap(p => p.tabs.map(t => t.id));

        if (!allTabs.includes(input.tab_id)) {
          const summary = layout.panes
            .map(p => `${p.id}:[${p.tabs.map(t => t.id).join(', ')}]`)
            .join(' ');

          return fail(
            `Tab "${input.tab_id}" is not open. Current tabs: ${summary || 'none'}.`,
          );
        }
      }

      if (input.action === 'move') {
        if (!input.pane && !input.split) {
          return fail('action "move" requires `pane` and/or `split`.');
        }

        opts.markAgentAction();
        const ack = await opts.emitCommand({
          action: 'move',
          threadId: opts.threadId,
          tabId: input.tab_id,
          ...(input.pane ? {pane: input.pane} : {}),
          ...(input.split ? {split: input.split} : {}),
        });

        if (!ack.ok) {
          return fail(ack.error ?? `Could not move tab "${input.tab_id}".`);
        }

        const msg = `Moved tab "${input.tab_id}" ${input.split ? `to new split (${input.split} of ${input.pane ?? 'chat'})` : `to pane ${input.pane}`}.`;

        return ok(msg, msg);
      }

      opts.markAgentAction();
      const ack = await opts.emitCommand({
        action: 'close',
        threadId: opts.threadId,
        tabId: input.tab_id,
      });

      if (!ack.ok) {
        return fail(ack.error ?? `Could not close tab "${input.tab_id}".`);
      }

      const msg = `Closed tab "${input.tab_id}".`;

      return ok(msg, msg);
    },
  });
}
