import {z} from 'zod';

import {BROWSER_APP, BotInput, BotRoutineInput, type Bot} from './bots.ts';
import {WorkspaceIconInput} from './inputs.ts';
import {BotTriggerInput, LoopWhen} from './triggers.ts';

export const BOT_SHARE_FORMAT = 'n8n-werk-bot';
export const LEGACY_BOT_SHARE_FORMAT = 'n8n-loop-bot';
export const BOT_SHARE_VERSION = 1;

// An explicit allowlist in both directions. New host fields (including permissions,
// local paths and team links) must never silently become portable.
const PortableBot = BotInput.pick({
  name: true,
  job: true,
  face: true,
  shape: true,
  model: true,
  access: true,
}).extend({
  job: BotInput.shape.job.default(''),
  icon: WorkspaceIconInput.strip().optional(),
  mcpServers: BotInput.shape.mcpServers.default([]),
  routines: z
    .array(BotRoutineInput.pick({prompt: true, schedule: true, enabled: true}))
    .max(20)
    .default([]),
  triggers: z
    .array(
      BotTriggerInput.pick({
        prompt: true,
        enabled: true,
        gather: true,
      }).extend({when: LoopWhen}),
    )
    .max(20)
    .optional(),
});

/** Remove local references even inside otherwise portable fields. */
function portable(bot: z.infer<typeof PortableBot>) {
  bot.mcpServers = [...new Set(bot.mcpServers)];

  if (bot.access) {
    const apps = new Set([BROWSER_APP, ...bot.mcpServers]);

    for (const name of Object.keys(bot.access)) {
      if (!apps.has(name)) delete bot.access[name];
    }
  }

  for (const {when} of bot.triggers ?? []) {
    if (!when.match) continue;

    for (const [key, values] of Object.entries(when.match)) {
      if (key === 'workspace' || key === 'project' || !values.length)
        delete when.match[key];
    }

    if (!Object.keys(when.match).length) delete when.match;
  }

  return bot;
}

export function exportBotShare(bot: Bot | BotInput) {
  // Never share a local account binding or private subscription arguments.
  const parsed = PortableBot.safeParse({
    ...bot,
    ...(bot.triggers && {
      triggers: bot.triggers.filter(t => t.when.source === 'loop'),
    }),
  });

  if (!parsed.success) return null;

  return {
    format: BOT_SHARE_FORMAT,
    version: BOT_SHARE_VERSION,
    bot: portable(parsed.data),
  };
}

export function formatBotShareJson(bot: Bot | BotInput): string | null {
  const doc = exportBotShare(bot);

  return doc && `${JSON.stringify(doc, null, 2)}\n`;
}

export function botShareFilename(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

  return `${slug || 'bot'}.werkbot.json`;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

type ParseResult =
  | {ok: true; bot: BotInput; warnings: string[]}
  | {ok: false; error: string};

/** Return a draft for review, never a saved bot. Tolerate newer cosmetic options and events. */
export function parseBotShare(text: string): ParseResult {
  let raw: unknown;

  try {
    raw = JSON.parse(text);
  } catch {
    return {
      ok: false,
      error: 'Invalid JSON. Choose a bot file or paste its JSON.',
    };
  }

  if (!isObject(raw)) return {ok: false, error: 'Expected a JSON object.'};
  if (raw.format !== BOT_SHARE_FORMAT && raw.format !== LEGACY_BOT_SHARE_FORMAT)
    return {ok: false, error: 'Not a Boxy bot file (invalid format).'};
  if (raw.version !== BOT_SHARE_VERSION)
    return {
      ok: false,
      error: `Unsupported bot share version ${typeof raw.version === 'number' ? raw.version : '(unknown)'}.`,
    };
  const bot = raw.bot;
  if (!isObject(bot))
    return {ok: false, error: 'Bot file is missing its "bot" configuration.'};

  const warnings: string[] = [];
  const extra = Object.keys(bot).filter(
    k => !Object.hasOwn(PortableBot.shape, k),
  );

  if (extra.length)
    warnings.push(`Ignored unsupported fields: ${extra.join(', ')}.`);

  for (const field of ['face', 'shape'] as const) {
    const value = bot[field];

    if (
      typeof value === 'string' &&
      !PortableBot.shape[field].safeParse(value).success
    ) {
      warnings.push(`Ignored unknown ${field} "${value}".`);
      delete bot[field];
    }
  }

  if (!PortableBot.shape.icon.safeParse(bot.icon).success) {
    warnings.push('Ignored unrecognized bot icon.');
    delete bot.icon;
  }

  if (Array.isArray(bot.triggers)) {
    bot.triggers = bot.triggers.filter((trigger: unknown) => {
      if (!isObject(trigger) || !isObject(trigger.when)) return true;
      const {source, event} = trigger.when;
      if (typeof source !== 'string' || typeof event !== 'string') return true;
      if (LoopWhen.safeParse({source, event}).success) return true;
      warnings.push(`Skipped unsupported trigger "${event}".`);

      return false;
    });
  }

  const parsed = PortableBot.safeParse(bot);

  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const [field, index] = issue.path;
    const label =
      typeof index === 'number' &&
      (field === 'routines' || field === 'triggers')
        ? `${field === 'routines' ? 'Routine' : 'Trigger'} #${index + 1}`
        : `Bot ${String(field)}`;

    return {ok: false, error: `${label}: ${issue.message}`};
  }

  if (
    parsed.data.triggers?.some(
      t => t.when.match?.workspace?.length || t.when.match?.project?.length,
    )
  ) {
    warnings.push(
      'Removed local workspace filters. Review which workspaces each trigger should run on.',
    );
  }

  return {ok: true, bot: {...portable(parsed.data), policy: 'ask'}, warnings};
}
