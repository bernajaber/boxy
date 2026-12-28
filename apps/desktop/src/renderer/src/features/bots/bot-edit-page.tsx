import {
  type ApprovalPolicy,
  describeRule,
  type PermissionRule,
} from '@n8n-werk/protocol';
import {
  BROWSER_APP,
  type Bot,
  type BotAccess,
  type BotFace,
  type BotInput,
  type BotRoutineInput,
  type BotShape,
  accessIn,
  randomBotFace,
  randomBotShape,
} from '@n8n-werk/protocol/host-api/bots';
import type {ModView} from '@n8n-werk/protocol/host-api/mods';
import {
  describeSchedule,
  type Schedule,
  nextRunAt,
  onceScheduleAt,
} from '@n8n-werk/protocol/host-api/schedule';
import {
  describeTrigger,
  type BotTriggerInput,
  GATHER_CHOICES,
  TRIGGER_EVENTS,
  TRIGGER_SUBJECTS,
  type LoopWhen,
  type ModTriggerDisplay,
  type ModWhen,
  type TriggerSubject,
  gatherWords,
  subjectActions,
  subjectLabel,
  triggerAction,
  triggerDescription,
  type TriggerEventType,
  type TriggerFieldSpec,
  leadField,
  triggerEventSpec,
} from '@n8n-werk/protocol/host-api/triggers';
import {
  GlobeIcon,
  PlayIcon,
  Share2Icon,
  Trash2Icon,
  UploadIcon,
} from 'lucide-react';
import {type ReactNode, useEffect, useState} from 'react';

import {PlusIcon} from '@/components/icons';
import {InfoHint} from '@/components/info-hint';
import {
  ItemDetail,
  ItemIcon,
  ItemMain,
  ItemName,
  ItemRow,
  ItemText,
} from '@/components/item-row';
import {Page, PageActions, PageBody} from '@/components/page';
import {SearchSelect} from '@/components/search-select';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {Tabs, TabsContent, TabsList, TabsTrigger} from '@/components/ui/tabs';
import {Textarea} from '@/components/ui/textarea';
import {useFeatureFlag} from '@/features/feature-flags';
import {
  ServerRow,
  serverRowActions,
  signInFileOf,
  useMcpView,
} from '@/features/mcp';
import {useMods} from '@/features/mods/use-mods';
import {POLICIES} from '@/features/settings/policies';
import {useSettings} from '@/features/settings/use-settings';
import {useLatest} from '@/lib/hooks';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';
import {relativeTime} from '@/lib/relative-time';
import {cn} from '@/lib/utils';

import {BotFacePicker} from './bot-face';
import {BotImportDialog} from './bot-import-dialog';
import {BotShareDialog} from './bot-share-dialog';
import {BotWorkspacesPicker} from './bot-workspaces-picker';

/** An app's one picker: whether the bot has it at all, and how far it may go there. */
const ACCESS: {value: BotAccess | 'off'; label: string; description: string}[] =
  [
    {value: 'off', label: 'Off', description: "Can't use it"},
    {
      value: 'read',
      label: 'Reads only',
      description: 'Looks things up, never changes anything',
    },
    {
      value: 'ask',
      label: 'Asks first',
      description: 'Looks freely, asks you before every change',
    },
    {
      value: 'auto',
      label: 'Does it all',
      description: 'Reads and changes without asking',
    },
  ];

const RULE_DECISIONS = [
  {value: 'allow', label: 'Just do it'},
  {value: 'deny', label: 'Never'},
];

type Freq = Schedule['kind'];

const FREQS: {value: Freq; label: string}[] = [
  {value: 'daily', label: 'Every day'},
  {value: 'weekdays', label: 'Weekdays'},
  {value: 'weekly', label: 'Every week'},
  {value: 'hourly', label: 'Every hour'},
  {value: 'once', label: 'Once'},
];

const DAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

/** A schedule with the same time (or minute) and day, at another frequency. */
function withFreq(s: Schedule, freq: Freq): Schedule {
  const time = s.kind === 'hourly' ? '09:00' : s.time;

  switch (freq) {
    case 'hourly':
      return {kind: 'hourly', minute: s.kind === 'hourly' ? s.minute : 0};
    case 'weekly':
      return {kind: 'weekly', day: s.kind === 'weekly' ? s.day : 1, time};

    case 'once': {
      if (s.kind === 'once') return s;
      const now = Date.now();
      if (s.kind === 'hourly')
        return onceScheduleAt(Math.ceil((now + 60 * 60_000) / 60_000) * 60_000);
      const next = nextRunAt({kind: 'daily', time}, now);

      return onceScheduleAt(next ?? now + 60 * 60_000);
    }

    default:
      return {kind: freq, time};
  }
}

interface Draft {
  icon?: BotInput['icon'];
  name: string;
  job: string;
  face: BotFace;
  /** Absent: an orb. */
  shape?: BotShape;
  mcpServers: string[];
  access: Record<string, BotAccess>;
  rules: PermissionRule[];
  folders: string[];
  /** The workspaces whose sidebar lists it, by id; empty for every workspace. */
  workspaces: string[];
  policy: ApprovalPolicy;
  /** Null until picked here: a new bot then starts on the quick model the host picks. */
  model: string | null;
  routines: BotRoutineInput[];
  triggers: BotTriggerInput[];
  canCreateBots: boolean;
  muted: boolean;
}

/** The other bots' looks, so a new bot starts on a colour and shape they use least. */
type Taken = readonly Pick<Bot, 'face' | 'shape'>[];

function toDraft(bot: Bot | undefined, taken: Taken, start?: BotInput): Draft {
  const faces = taken.map(b => b.face);
  const shapes = taken.map(b => b.shape);

  if (!bot && start)
    return {
      icon: start.icon,
      name: start.name,
      job: start.job,
      face: start.face ?? randomBotFace(faces),
      shape: start.shape ?? randomBotShape(shapes),
      mcpServers: start.mcpServers,
      access: start.access ?? {},
      rules: start.rules ?? [],
      folders: start.folders ?? [],
      workspaces: start.workspaces ?? [],
      policy: start.policy,
      model: start.model ?? null,
      routines: start.routines,
      triggers: start.triggers ?? [],
      canCreateBots: start.canCreateBots ?? false,
      muted: start.muted ?? false,
    };
  if (!bot)
    return {
      name: '',
      job: '',
      face: randomBotFace(faces),
      shape: randomBotShape(shapes),
      mcpServers: [],
      access: {},
      rules: [],
      folders: [],
      workspaces: [],
      policy: 'ask',
      model: null,
      routines: [],
      triggers: [],
      canCreateBots: false,
      muted: false,
    };

  return {
    name: bot.name,
    job: bot.job,
    face: bot.face ?? randomBotFace(faces),
    ...(bot.shape && {shape: bot.shape}),
    mcpServers: bot.mcpServers,
    access: bot.access ?? {},
    rules: bot.rules ?? [],
    folders: bot.folders ?? [],
    workspaces: bot.workspaces ?? [],
    policy: bot.policy,
    model: bot.model ?? null,
    routines: bot.routines.map(({id, prompt, schedule, enabled}) => ({
      id,
      prompt,
      schedule,
      enabled,
    })),
    triggers: (bot.triggers ?? []).map(
      ({id, when, prompt, enabled, gather}) => ({
        id,
        when,
        prompt,
        enabled,
        gather,
      }),
    ),
    canCreateBots: bot.canCreateBots ?? false,
    muted: bot.muted ?? false,
  };
}

function AutomationRow({
  title,
  prompt,
  enabled,
  onToggle,
  status,
  defaultOpen = false,
  children,
}: {
  title: string;
  prompt: string;
  enabled: boolean;
  onToggle: (enabled: boolean) => void;
  status: string;
  defaultOpen?: boolean;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(defaultOpen);

  return (
    <div className="py-4 [&+&]:border-t [&+&]:border-hairline-soft">
      <div className="flex items-start gap-3">
        <button
          type="button"
          aria-expanded={editing}
          onClick={() => setEditing(!editing)}
          className="min-w-0 flex-1 cursor-pointer text-left wrap-anywhere"
        >
          <span className="block type-small font-medium">{title}</span>
          {!editing && (
            <span className="mt-1 block type-small text-muted-ink">
              {prompt}
            </span>
          )}
          <span className="mt-1 block type-caption text-muted-soft">
            {status}
          </span>
        </button>
        <Button variant="ghost" size="xs" onClick={() => setEditing(!editing)}>
          {editing ? 'Close' : 'Edit'}
        </Button>
        <Switch
          checked={enabled}
          onCheckedChange={onToggle}
          aria-label={title}
        />
      </div>
      {editing && children}
    </div>
  );
}

function AutomationRequest({bot, openChat}: {bot: Bot; openChat: () => void}) {
  const [request, setRequest] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  if (request === null)
    return (
      <Button
        variant="ghost"
        size="xs"
        className="self-start"
        onClick={() => setRequest('')}
      >
        <PlusIcon size={12} /> Add automation
      </Button>
    );

  const ask = async () => {
    if (!request?.trim() || sending) return;
    setSending(true);
    setError('');

    try {
      const sent = await host.messageThread(bot.threadId, {
        text: 'Set up an automation for me: ' + request.trim(),
        attachments: [],
      });

      if (sent) openChat();
      else
        setError(
          'Could not start the conversation. Try again when the bot is free.',
        );
    } catch (err) {
      setError(ipcErrorMessage(err));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <Textarea
        autoFocus
        aria-label="Describe the automation"
        placeholder="When a thread fails, tell me what went wrong."
        value={request}
        disabled={sending}
        onChange={e => setRequest(e.target.value)}
      />
      {error && (
        <p role="alert" className="type-caption text-warning-ink">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex-1 type-caption text-muted-ink">
          {bot.policy === 'auto' || bot.policy === 'yolo'
            ? 'This bot can set up some automations without asking again.'
            : 'Review the proposal in chat before it starts.'}
        </span>
        <Button
          variant="ghost"
          size="xs"
          disabled={sending}
          onClick={() => {
            setRequest(null);
            setError('');
          }}
        >
          Cancel
        </Button>
        <Button size="xs" disabled={sending || !request.trim()} onClick={ask}>
          Ask {bot.name}
        </Button>
      </div>
    </div>
  );
}

function RoutineRow({
  routine,
  onChange,
  onRemove,
  onRun,
  cantRun,
  lastRunAt,
}: {
  routine: BotRoutineInput;
  onChange: (next: BotRoutineInput) => void;
  onRemove: () => void;
  /** Sends the saved routine now, whatever its schedule. */
  onRun: () => void;
  /** Why it can't run now: not saved yet, or the bot is busy. */
  cantRun: string | undefined;
  /** When this routine last ran, if ever. */
  lastRunAt?: number | null;
}) {
  const s = routine.schedule;
  const [renderedAt] = useState(() => Date.now());
  const ranOnce = s.kind === 'once' && !routine.enabled && lastRunAt != null;
  const onceInPast =
    s.kind === 'once' && routine.enabled && nextRunAt(s, renderedAt) === null;

  return (
    <AutomationRow
      title={describeSchedule(s)}
      prompt={routine.prompt}
      enabled={routine.enabled}
      onToggle={enabled => onChange({...routine, enabled})}
      status={[
        ranOnce
          ? 'Completed'
          : !routine.enabled
            ? 'Paused'
            : onceInPast
              ? 'In the past'
              : 'Scheduled',
        lastRunAt && lastRunText(lastRunAt),
      ]
        .filter(Boolean)
        .join(' · ')}
    >
      <div className="mt-3 flex flex-col gap-2">
        <div className="flex items-start gap-2">
          <Textarea
            value={routine.prompt}
            onChange={e => onChange({...routine, prompt: e.target.value})}
            placeholder="What to do, e.g. Check Slack and PostHog for new bug reports and group duplicates"
            className="min-h-10 flex-1"
          />
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onRemove}
            aria-label="Remove routine"
          >
            <Trash2Icon size={14} />
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <SettingsSelect
            small
            label={FREQS.find(f => f.value === s.kind)!.label}
            value={s.kind}
            onValueChange={v =>
              onChange({...routine, schedule: withFreq(s, v as Freq)})
            }
            options={FREQS}
          />
          {s.kind === 'weekly' && (
            <SettingsSelect
              small
              label={`on ${DAYS[s.day]}`}
              value={String(s.day)}
              onValueChange={v =>
                onChange({...routine, schedule: {...s, day: Number(v)}})
              }
              options={DAYS.map((name, i) => ({value: String(i), label: name}))}
            />
          )}
          {s.kind === 'once' && (
            <Input
              type="date"
              aria-label="Date"
              value={s.date}
              onChange={e =>
                e.target.value &&
                onChange({...routine, schedule: {...s, date: e.target.value}})
              }
              className="h-7 w-[136px]"
            />
          )}
          {s.kind === 'hourly' ? (
            <SettingsSelect
              small
              label={`at :${String(s.minute).padStart(2, '0')}`}
              value={String(s.minute)}
              onValueChange={v =>
                onChange({...routine, schedule: {...s, minute: Number(v)}})
              }
              options={[0, 15, 30, 45].map(m => ({
                value: String(m),
                label: `:${String(m).padStart(2, '0')} past the hour`,
              }))}
            />
          ) : (
            <Input
              type="time"
              aria-label="Time"
              value={s.time}
              onChange={e =>
                e.target.value &&
                onChange({...routine, schedule: {...s, time: e.target.value}})
              }
              className="h-7 w-[104px]"
            />
          )}
          {onceInPast && (
            <span className="type-caption text-warning-ink">In the past</span>
          )}
          <span className="flex-1" />
          {/* Wrapped so the reason still shows on hover while the button is disabled. */}
          <span title={cantRun ?? 'Send it to the bot now'}>
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-ink"
              disabled={cantRun !== undefined}
              onClick={onRun}
            >
              <PlayIcon size={12} />
              Run now
            </Button>
          </span>
        </div>
      </div>
    </AutomationRow>
  );
}

/** A project the user works in, for a trigger to narrow its events to. */
export interface TriggerProject {
  id: string;
  name: string;
}

const ANY = '';

/**
 * One of an event's fields as a picker: anything, or one value. A trigger the bot set up itself may hold several
 * values; they read joined with "or" until one is picked here. Projects read as a place: "in loop".
 */
function FieldPicker({
  field,
  values,
  projects,
  onChange,
}: {
  field: TriggerFieldSpec;
  values: readonly string[];
  projects: readonly TriggerProject[];
  onChange: (values: string[]) => void;
}) {
  const options = field.workspaces
    ? projects.map(p => ({value: p.id, label: p.name}))
    : (field.options ?? []);

  const name = (v: string) =>
    options.find(o => o.value === v)?.label ??
    (field.workspaces ? 'a removed workspace' : v);

  const picked = values.length ? values.map(name).join(' or ') : undefined;
  const label = field.workspaces
    ? `in ${picked ?? field.any.toLowerCase()}`
    : (picked ?? field.any);

  return (
    <SettingsSelect
      small
      variant="ghost"
      align="start"
      aria-label={field.label}
      heading={field.label}
      label={label}
      value={values.length === 1 ? values[0]! : ANY}
      onValueChange={v => onChange(v === ANY ? [] : [v])}
      options={[{value: ANY, label: field.any}, ...options]}
    />
  );
}

/** What a trigger watches: only subjects some event has, so a source's subjects show once it has events. */
const SUBJECT_CHOICES = TRIGGER_SUBJECTS.filter(s =>
  TRIGGER_EVENTS.some(e => e.subject === s.id),
).map(s => ({value: s.id, label: s.label}));

/** How often a trigger asks, in a few words: "each time", "every 15 minutes", "every hour". */
function gatherLabel(minutes: number) {
  if (!minutes) return 'each time';
  if (minutes === 60) return 'every hour';
  if (minutes === 1) return 'every minute';

  return `every ${gatherWords(minutes)}`;
}

/** What the how-often choice means, for its info tip. */
function gatherDescription(minutes: number) {
  return minutes
    ? `Gathers what happens for ${gatherWords(minutes)}, then asks once about all of it.`
    : 'Asks as soon as it happens.';
}

/** Each event on its own, or a window's worth as one message; a bot may set a window not on the list, which still shows. */
function gatherOptions(current: number) {
  const all = [...new Set<number>([...GATHER_CHOICES, current])].sort(
    (a, b) => a - b,
  );

  return all.map(m => ({value: String(m), label: gatherLabel(m)}));
}

/** When it last fired, once it has. */
function lastRunText(at: number) {
  const ago = relativeTime(at);

  return 'Last ran ' + (ago === 'now' ? 'just now' : ago + ' ago');
}

const MOD_SUBJECT_PREFIX = 'mod:';

function buildSubjectOptions(
  boardOn: boolean,
  includeBoard: boolean,
  mods: readonly ModView[],
  currentMod?: {id: string; name: string},
): {value: string; label: string; description?: string}[] {
  const loopChoices: {value: string; label: string; description?: string}[] =
    SUBJECT_CHOICES.filter(s => s.value !== 'board' || boardOn || includeBoard);

  const activeMods = mods.filter(
    m => m.enabled && m.status === 'active' && m.triggerEvents.length > 0,
  );

  const modChoices = activeMods.map(m => ({
    value: `${MOD_SUBJECT_PREFIX}${m.id}`,
    label: m.name,
    description: 'Mod',
  }));

  if (currentMod && !activeMods.some(m => m.id === currentMod.id)) {
    modChoices.push({
      value: `${MOD_SUBJECT_PREFIX}${currentMod.id}`,
      label: currentMod.name,
      description: 'Mod',
    });
  }

  return [...loopChoices, ...modChoices];
}

function LoopEventFields({
  when,
  projects,
  mods,
  onChange,
}: {
  when: LoopWhen;
  projects: readonly TriggerProject[];
  mods: readonly ModView[];
  onChange: (when: LoopWhen | ModWhen) => void;
}) {
  const boardOn = useFeatureFlag('board');
  const spec = triggerEventSpec(when.event);
  const subjectChoices = buildSubjectOptions(
    boardOn,
    spec.subject === 'board',
    mods,
  );

  const lead = leadField(spec);
  const match = when.match ?? {};
  const leadValues = lead ? (match[lead.key] ?? []) : [];
  const action = triggerAction(when);
  const narrowed = action !== spec.action;
  // Several values (a bot can set that up) read as the action and its values, until one is picked.
  const actionLabel =
    !narrowed && lead && leadValues.length
      ? `${action}: ${leadValues
          .map(v => lead.options?.find(o => o.value === v)?.label ?? v)
          .join(' or ')}`
      : action;

  const setMatch = (next: Record<string, string[]>) =>
    onChange({...when, match: next});

  /** Waits for `event`, narrowed by its lead field to `value` if given; fields both events have (the project) carry over. */
  const choose = (event: TriggerEventType, value?: string) => {
    const next = triggerEventSpec(event);
    const nextLead = leadField(next);
    const kept = Object.fromEntries(
      Object.entries(match).filter(
        ([k]) => k !== nextLead?.key && next.fields.some(f => f.key === k),
      ),
    );

    onChange({
      source: 'loop',
      event,
      match: value && nextLead ? {...kept, [nextLead.key]: [value]} : kept,
    });
  };

  const actions = subjectActions(spec.subject);

  return (
    <>
      <SettingsSelect
        small
        align="start"
        aria-label="When"
        heading="When"
        label={subjectLabel(spec.subject)}
        value={spec.subject}
        onValueChange={v => {
          // A new subject starts at its first action; staying on the same one keeps what's picked.
          if (v === spec.subject) return;

          if (v.startsWith(MOD_SUBJECT_PREFIX)) {
            const modId = v.slice(MOD_SUBJECT_PREFIX.length);
            const mod = mods.find(m => m.id === modId);
            const first = mod?.triggerEvents[0];
            if (first) onChange({source: 'mod', modId, event: first.id});

            return;
          }

          choose(subjectActions(v as TriggerSubject)[0]!.event);
        }}
        options={subjectChoices}
      />
      {actions.length > 1 ? (
        <SettingsSelect
          small
          variant="ghost"
          align="start"
          aria-label="Does what"
          heading={`${subjectLabel(spec.subject)}…`}
          label={actionLabel}
          value={
            narrowed
              ? `${spec.type}:${leadValues[0]}`
              : leadValues.length
                ? ANY
                : spec.type
          }
          onValueChange={v => {
            const a = actions.find(x => x.value === v);
            if (a) choose(a.event, a.lead);
          }}
          options={actions.map(a => ({value: a.value, label: a.action}))}
        />
      ) : (
        <span className="px-1.5 type-caption text-ink">{actionLabel}</span>
      )}
      <InfoHint
        size={13}
        contentClassName="max-w-64"
        label="About this trigger"
      >
        {triggerDescription(when)}
      </InfoHint>
      {spec.fields
        .filter(f => f !== lead)
        .map(f => (
          <FieldPicker
            key={f.key}
            field={f}
            values={match[f.key] ?? []}
            projects={projects}
            onChange={values => {
              const {[f.key]: _, ...rest} = match;
              setMatch(values.length ? {...rest, [f.key]: values} : rest);
            }}
          />
        ))}
    </>
  );
}

function ModEventFields({
  when,
  projects,
  mods,
  onChange,
}: {
  when: ModWhen;
  projects: readonly TriggerProject[];
  mods: readonly ModView[];
  onChange: (when: LoopWhen | ModWhen) => void;
}) {
  const boardOn = useFeatureFlag('board');
  const mod = mods.find(m => m.id === when.modId);
  const modName = mod?.name ?? when.modId;
  const events = mod?.triggerEvents ?? [];
  const spec = events.find(e => e.id === when.event);
  const match = when.match ?? {};
  const subjectChoices = buildSubjectOptions(boardOn, false, mods, {
    id: when.modId,
    name: modName,
  });

  const setMatch = (next: Record<string, string[]>) => {
    const {match: _, ...rest} = when;
    onChange(Object.keys(next).length ? {...rest, match: next} : rest);
  };

  const eventOptions = events.map(e => ({
    value: e.id,
    label: e.label,
    ...(e.description ? {description: e.description} : {}),
  }));

  if (!spec) {
    eventOptions.push({value: when.event, label: when.event});
  }

  return (
    <>
      <SettingsSelect
        small
        align="start"
        aria-label="When"
        heading="When"
        label={modName}
        value={`${MOD_SUBJECT_PREFIX}${when.modId}`}
        onValueChange={v => {
          if (v === `${MOD_SUBJECT_PREFIX}${when.modId}`) return;

          if (v.startsWith(MOD_SUBJECT_PREFIX)) {
            const nextModId = v.slice(MOD_SUBJECT_PREFIX.length);
            const nextMod = mods.find(m => m.id === nextModId);
            const first = nextMod?.triggerEvents[0];
            if (first)
              onChange({source: 'mod', modId: nextModId, event: first.id});

            return;
          }

          onChange({
            source: 'loop',
            event: subjectActions(v as TriggerSubject)[0]!.event,
          });
        }}
        options={subjectChoices}
      />
      {eventOptions.length > 1 ? (
        <SettingsSelect
          small
          variant="ghost"
          align="start"
          aria-label="Event"
          heading={`${modName}…`}
          label={spec?.label ?? when.event}
          value={when.event}
          onValueChange={v => {
            if (v === when.event) return;
            onChange({source: 'mod', modId: when.modId, event: v});
          }}
          options={eventOptions}
        />
      ) : (
        <span className="px-1.5 type-caption text-ink">
          {spec?.label ?? when.event}
        </span>
      )}
      {spec?.description && (
        <InfoHint
          size={13}
          contentClassName="max-w-64"
          label="About this trigger"
        >
          {spec.description}
        </InfoHint>
      )}
      {(spec?.fields ?? []).map(f => {
        const fieldValues = Object.hasOwn(match, f.key)
          ? (match[f.key] ?? [])
          : [];

        const anyLabel = f.any ?? `Any ${f.label.toLowerCase()}`;

        if (f.projects || f.options?.length) {
          return (
            <FieldPicker
              key={f.key}
              field={{
                key: f.key,
                label: f.label,
                any: anyLabel,
                ...(f.options ? {options: f.options} : {}),
                ...(f.projects ? {projects: true} : {}),
              }}
              values={fieldValues}
              projects={projects}
              onChange={values => {
                const {[f.key]: _, ...rest} = match;
                setMatch(values.length ? {...rest, [f.key]: values} : rest);
              }}
            />
          );
        }

        return (
          <ModFreeTextFieldInput
            key={f.key}
            label={f.label}
            placeholder={anyLabel}
            values={fieldValues}
            onChange={values => {
              const {[f.key]: _, ...rest} = match;
              setMatch(values.length ? {...rest, [f.key]: values} : rest);
            }}
          />
        );
      })}
    </>
  );
}

function parseFreeTextValues(raw: string): string[] {
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

function ModFreeTextFieldInput({
  label,
  placeholder,
  values,
  onChange,
}: {
  label: string;
  placeholder: string;
  values: readonly string[];
  onChange: (values: string[]) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);

  return (
    <Input
      aria-label={label}
      placeholder={placeholder}
      value={draft ?? values.join(', ')}
      onFocus={() => setDraft(values.join(', '))}
      onChange={e => {
        const raw = e.target.value;
        setDraft(raw);
        onChange(parseFreeTextValues(raw));
      }}
      onBlur={() => setDraft(null)}
      className="h-7 w-36 type-caption"
    />
  );
}

function TriggerRow({
  trigger,
  projects,
  mods,
  modEventDisplay,
  fired,
  health,
  onChange,
  onRemove,
}: {
  trigger: BotTriggerInput;
  health?: string;
  projects: readonly TriggerProject[];
  mods: readonly ModView[];
  modEventDisplay: (
    modId: string,
    event: string,
  ) => ModTriggerDisplay | undefined;
  /** How often the saved trigger fired, and when last; absent for one not saved yet. */
  fired?: {count: number; lastAt: number | null};
  onChange: (next: BotTriggerInput) => void;
  onRemove: () => void;
}) {
  const {when} = trigger;
  const title = describeTrigger(
    when,
    id => projects.find(p => p.id === id)?.name,
    modEventDisplay,
  );

  const status = [
    !trigger.enabled
      ? 'Paused'
      : health && health !== 'Off'
        ? health.replace(/^Listening\b/, 'Watching')
        : when.source === 'loop' || when.source === 'mod'
          ? 'Watching'
          : 'Enabled',
    trigger.gather ? gatherLabel(trigger.gather) : null,
    fired?.lastAt && lastRunText(fired.lastAt),
    fired?.count
      ? fired.count + ' ' + (fired.count === 1 ? 'run' : 'runs')
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const modSpec =
    when.source === 'mod'
      ? mods
          .find(m => m.id === when.modId)
          ?.triggerEvents.find(e => e.id === when.event)
      : undefined;

  const example =
    trigger.when.source === 'loop'
      ? triggerEventSpec(trigger.when.event).example
      : (modSpec?.example ?? 'Summarize what changed and flag anything urgent');

  const changeWhen = (when: BotTriggerInput['when']) =>
    onChange({...trigger, when});

  return (
    <AutomationRow
      title={title}
      prompt={trigger.prompt}
      enabled={trigger.enabled}
      onToggle={enabled => onChange({...trigger, enabled})}
      status={status}
      defaultOpen={!trigger.id && !trigger.prompt}
    >
      <div className="mt-3 flex flex-col gap-2">
        {trigger.when.source === 'mcp' && (
          <p className="type-caption text-muted-ink">
            To change what this app watches, ask the bot in chat.
          </p>
        )}
        <div className="flex items-start gap-2">
          <Textarea
            value={trigger.prompt}
            onChange={e => onChange({...trigger, prompt: e.target.value})}
            aria-label="What to do"
            placeholder={`What to do, e.g. ${example}`}
            className="min-h-10 flex-1"
          />
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={onRemove}
            aria-label="Remove trigger"
          >
            <Trash2Icon size={14} />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {trigger.when.source === 'loop' && (
            <LoopEventFields
              when={trigger.when}
              projects={projects}
              mods={mods}
              onChange={changeWhen}
            />
          )}
          {trigger.when.source === 'mod' && (
            <ModEventFields
              when={trigger.when}
              projects={projects}
              mods={mods}
              onChange={changeWhen}
            />
          )}
          <SettingsSelect
            small
            variant="ghost"
            align="start"
            aria-label="How often"
            heading="How often"
            label={gatherLabel(trigger.gather ?? 0)}
            value={String(trigger.gather ?? 0)}
            onValueChange={v => {
              const {gather: _, ...rest} = trigger;
              onChange(Number(v) ? {...rest, gather: Number(v)} : rest);
            }}
            options={gatherOptions(trigger.gather ?? 0)}
          />
          <InfoHint
            size={13}
            contentClassName="max-w-64"
            label="About how often"
          >
            {gatherDescription(trigger.gather ?? 0)}
          </InfoHint>
        </div>
      </div>
    </AutomationRow>
  );
}

/** The browser's picker: every bot has it, so it can't be turned off, and opening and reading pages never asks. */
const BROWSER_ACCESS: {value: BotAccess; label: string; description: string}[] =
  [
    {
      value: 'read',
      label: 'Reads only',
      description: 'Opens and reads pages, never clicks or types',
    },
    {
      value: 'ask',
      label: 'Asks first',
      description: 'Reads pages freely, asks you before clicking or typing',
    },
    {
      value: 'auto',
      label: 'Does it all',
      description: 'Reads, clicks and types without asking',
    },
  ];

function AccessPicker({
  app,
  value,
  onChange,
  options = ACCESS,
}: {
  app: string;
  value: BotAccess | 'off';
  onChange: (v: BotAccess | 'off') => void;
  options?: typeof ACCESS;
}) {
  return (
    <SettingsSelect
      small
      aria-label={`What it may do in ${app}`}
      heading={`In ${app}, it…`}
      label={options.find(a => a.value === value)!.label}
      value={value}
      onValueChange={v => onChange(v as BotAccess | 'off')}
      options={options}
    />
  );
}

/** The built-in browser, which every bot has, with how far it may go there. */
function BrowserRow({
  value,
  onChange,
}: {
  value: BotAccess;
  onChange: (v: BotAccess) => void;
}) {
  return (
    <ItemRow>
      <ItemMain>
        <ItemIcon className="border border-hairline-soft bg-surface text-ink">
          <GlobeIcon size={16} />
        </ItemIcon>
        <ItemText>
          <ItemName>Browser</ItemName>
          <ItemDetail>Opening and reading pages never asks</ItemDetail>
        </ItemText>
        <AccessPicker
          app="the browser"
          value={value}
          onChange={v => onChange(v as BotAccess)}
          options={BROWSER_ACCESS}
        />
      </ItemMain>
    </ItemRow>
  );
}

/** Makes a bot or changes one: its name and face, its job, the apps it can use, how freely it acts, and its routines. */
export function BotEditPage({
  existing,
  start,
  onSave,
  onDelete,
  onCancel,
  taken,
  busyReason,
  onRunRoutine,
  projects = [],
}: {
  /** The bot being changed; undefined for a new one. */
  existing: Bot | undefined;
  /** The other bots, so a new bot starts on a colour and shape they use least. */
  taken: Taken;
  /** What a new bot starts from: the draft n8n Werk proposed from the user's description. */
  start?: BotInput;
  onSave: (input: BotInput) => Promise<void>;
  onDelete: (bot: Bot) => void;
  onCancel: () => void;
  /** Why the bot can't take a routine now (its conversation is busy), or undefined when it can. */
  busyReason?: string;
  /** Sends a saved routine now, by its id. */
  onRunRoutine?: (routineId: string) => void;
  /** The user's projects (not bots'), for triggers to narrow to. */
  projects?: readonly TriggerProject[];
}) {
  const [initial] = useState(() => toDraft(existing, taken, start));
  const [d, setD] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [importWarnings, setImportWarnings] = useState<string[] | null>(null);
  const [tab, setTab] = useState<
    'general' | 'behavior' | 'automations' | 'apps'
  >('general');

  const set = (patch: Partial<Draft>) => {
    setSaveError('');
    setD(prev => ({...prev, ...patch}));
  };

  const {view: mcp, send, run} = useMcpView();
  const modsState = useMods(true);
  const mods = modsState.view?.mods ?? [];

  const modEventDisplay = (
    modId: string,
    event: string,
  ): ModTriggerDisplay | undefined => {
    const mod = mods.find(m => m.id === modId);
    if (!mod) return undefined;
    const spec = mod.triggerEvents.find(e => e.id === event);

    return {
      modName: mod.name,
      ...(spec ? {eventLabel: spec.label} : {}),
      ...(spec?.fields ? {fields: spec.fields} : {}),
    };
  };

  const servers = (mcp?.servers ?? []).filter(s => s.state !== 'disabled');
  const isNew = !existing;
  const policy = POLICIES.find(p => p.value === d.policy)!;
  const settings = useSettings();
  const models = settings?.models ?? [];
  const missingModel =
    importWarnings &&
    d.model &&
    settings &&
    !models.some(m => m.id === d.model);

  const model = missingModel ? null : d.model;
  // A workspace removed since it was picked is left out; with none left, it shows in every workspace again.
  // Before the workspaces have loaded, what's picked is kept as it is.
  const botWorkspaces = d.workspaces ?? [];
  const shownIn = projects.length
    ? botWorkspaces.filter(id => projects.some(p => p.id === id))
    : botWorkspaces;

  const botMcpServers = d.mcpServers ?? [];
  const keptServers = botMcpServers.filter(n =>
    servers.some(s => s.name === n),
  );

  const missingApps =
    importWarnings && mcp
      ? botMcpServers.filter(n => !keptServers.includes(n))
      : [];

  // Before one is picked, the model a new bot would start on: the subagent one, else the default.
  const shownModel = models.find(
    m =>
      m.id === (model ?? settings?.subagentModelId ?? settings?.defaultModelId),
  );

  const generalInvalid = d.name.trim() === '';
  const automationsInvalid =
    !d.routines.every(r => r.prompt.trim() !== '') ||
    !d.triggers.every(t => t.prompt.trim() !== '');

  const canSave = !generalInvalid && !automationsInvalid;

  const automationsCount = d.routines.length + d.triggers.length;
  const tabs: {
    id: 'general' | 'behavior' | 'automations' | 'apps';
    label: string;
    count?: number;
    invalid?: boolean;
  }[] = [
    {id: 'general', label: 'General', invalid: generalInvalid},
    {id: 'behavior', label: 'Behavior'},
    {
      id: 'automations',
      label: 'Automations',
      count: automationsCount,
      invalid: automationsInvalid,
    },
    {id: 'apps', label: 'Apps', count: keptServers.length},
  ];

  // Escape goes back like Back does, wherever focus is (the page usually opens from a menu in the sidebar). In a
  // field it only leaves the field first, so a stray Escape mid-edit doesn't throw the unsaved words away. Menus,
  // pickers and dialogs on the page handle their own Escape and mark it handled.
  const cancel = useLatest(onCancel);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const el = document.activeElement;

      if (
        el instanceof HTMLElement &&
        (el.isContentEditable || el.matches('input, textarea, select'))
      ) {
        el.blur();

        return;
      }

      cancel.current();
    };

    window.addEventListener('keydown', onKey);

    return () => window.removeEventListener('keydown', onKey);
  }, [cancel]);

  // A run sends what's saved, so a routine new or reworded here waits for Save rather than running the old words.
  const cantRun = (r: BotRoutineInput): string | undefined => {
    const saved = existing?.routines.find(x => x.id === r.id);
    if (!saved || !onRunRoutine) return 'Save to run it';
    if (saved.prompt.trim() !== r.prompt.trim())
      return 'Save your changes to run it';

    return busyReason;
  };

  const save = async () => {
    setSaving(true);
    setSaveError('');

    try {
      await onSave({
        ...(d.icon && {icon: d.icon}),
        name: d.name,
        job: d.job,
        face: d.face,
        ...(d.shape && {shape: d.shape}),
        mcpServers: keptServers,
        access: {
          ...Object.fromEntries(
            keptServers.map(n => [n, d.access[n] ?? 'ask']),
          ),
          // Every bot has the browser, so its access is kept whatever apps it has.
          [BROWSER_APP]: accessIn(d.access, BROWSER_APP),
        },
        rules: d.rules,
        folders: d.folders,
        ...(shownIn.length && {workspaces: shownIn}),
        policy: d.policy,
        ...(model && {model}),
        routines: d.routines,
        triggers: d.triggers,
        ...(d.canCreateBots && {canCreateBots: true}),
        ...(d.muted && {muted: true}),
      });
    } catch (err) {
      setSaveError(ipcErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    // Laid out like Settings: each section's title in a rail beside its controls, stacking when the window is narrow.
    <Page
      wide
      className="@container/settings flex min-h-full max-w-[1040px] flex-col px-10 pb-0 max-md:px-4"
    >
      <PageBody className="flex-1 gap-0">
        <SettingsHeader
          onBack={onCancel}
          title={isNew ? 'New bot' : `${existing.name}'s settings`}
          description={
            importWarnings
              ? 'Review the imported job, app access and automations before creating this bot.'
              : start && isNew
                ? 'Here is how it would work. Change anything, then add it.'
                : isNew
                  ? 'Give your bot a job and choose which apps it can use.'
                  : 'Its job, what it may do, and what it did.'
          }
        >
          <Button
            variant="outline"
            size="sm"
            onClick={() => setDialogOpen(true)}
          >
            {isNew ? (
              <>
                <UploadIcon size={13} />
                Import bot
              </>
            ) : (
              <>
                <Share2Icon size={13} />
                Share
              </>
            )}
          </Button>
        </SettingsHeader>
        {importWarnings && (
          <div role="status" className="mb-2 type-small text-muted-ink">
            {importWarnings.map(w => (
              <p key={w}>{w}</p>
            ))}
            {missingModel && (
              <p>Model unavailable. This bot will use the local default.</p>
            )}
            {missingApps.length > 0 && (
              <p>
                Apps not connected and excluded on save:{' '}
                {missingApps.join(', ')}.
              </p>
            )}
          </div>
        )}

        <Tabs
          value={tab}
          onValueChange={v =>
            setTab(v as 'general' | 'behavior' | 'automations' | 'apps')
          }
          className="mt-2 gap-0"
        >
          <div className="overflow-x-auto border-b border-hairline-soft">
            <TabsList
              variant="line"
              aria-label="Bot settings sections"
              className="flex h-auto min-w-0 flex-nowrap items-center gap-5 p-0"
            >
              {tabs.map(t => (
                <TabsTrigger
                  key={t.id}
                  value={t.id}
                  className={cn(
                    'relative h-auto flex-none shrink-0 cursor-pointer gap-1.5 rounded-none border-0 bg-transparent px-0.5 pt-1 pb-2.5 type-small font-normal transition-colors duration-100 focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring group-data-horizontal/tabs:after:inset-x-0 group-data-horizontal/tabs:after:bottom-0 group-data-horizontal/tabs:after:h-0.5 after:bg-ink',
                    tab === t.id
                      ? 'font-medium text-ink data-active:text-ink'
                      : 'text-muted-ink hover:text-ink',
                  )}
                >
                  <span>{t.label}</span>
                  {typeof t.count === 'number' && t.count > 0 && (
                    <span className="type-caption text-muted-ink tabular-nums">
                      {t.count}
                    </span>
                  )}
                  {t.invalid && tab !== t.id && (
                    <span
                      title="Required field missing"
                      aria-label="Needs attention"
                      className="size-1.5 rounded-full bg-danger"
                    />
                  )}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <TabsContent value="general" keepMounted>
            <SettingsSection
              title="Name and job"
              hint="Describe what it should automate and how it should behave. It reads this before every run."
              className="border-t-0"
            >
              <div className="flex items-center gap-2">
                <BotFacePicker face={d.face} shape={d.shape} onChange={set} />
                <Input
                  value={d.name}
                  onChange={e => set({name: e.target.value})}
                  placeholder="Name, e.g. Bug monitor"
                  aria-label="Name"
                  className="h-10 flex-1 type-body font-medium"
                  autoFocus={isNew}
                />
              </div>
              <Textarea
                value={d.job}
                onChange={e => set({job: e.target.value})}
                aria-label="Its job"
                placeholder="e.g. Watch Slack bug reports and error spikes for regressions, group duplicates, and draft Linear tickets with repro context. Keep updates short and ask before creating issues."
                className="min-h-36"
              />
            </SettingsSection>

            {projects.length > 0 && (
              <SettingsSection
                title="Workspaces"
                hint="Where it shows in the sidebar. Outside a workspace, the sidebar lists every bot."
              >
                <SettingsCard>
                  <SettingsRow
                    title="Shows in"
                    description={
                      shownIn.length === 0
                        ? 'The sidebar of every workspace.'
                        : shownIn.length === 1
                          ? 'Only the sidebar of this workspace.'
                          : `Only the sidebars of these ${shownIn.length} workspaces.`
                    }
                  >
                    <BotWorkspacesPicker
                      workspaces={projects}
                      value={shownIn}
                      onChange={workspaces => set({workspaces})}
                    />
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
            )}
          </TabsContent>

          <TabsContent value="behavior" keepMounted>
            <SettingsSection
              title="How it acts"
              hint="What it may do in its own folder without asking, and the model it answers with."
              className="border-t-0"
            >
              <SettingsCard>
                <SettingsRow
                  title="Its files and commands"
                  description={`In its own folder${d.folders.length ? ' and the ones below' : ''}. ${policy.detail}`}
                >
                  <SettingsSelect
                    icon={<policy.icon size={13} />}
                    label={policy.label}
                    value={d.policy}
                    onValueChange={v => set({policy: v as ApprovalPolicy})}
                    options={POLICIES.map(p => ({
                      value: p.value,
                      label: p.label,
                      icon: <p.icon size={13} />,
                    }))}
                  />
                </SettingsRow>
                {models.length > 0 && (
                  <SettingsRow
                    title="Model"
                    description="What it thinks with. A quick one keeps answers fast."
                  >
                    <SearchSelect
                      aria-label="Model"
                      variant="filled"
                      align="end"
                      look="command"
                      value={shownModel?.id ?? ''}
                      placeholder="Pick a model"
                      searchPlaceholder="Search models…"
                      emptyText="No matching models."
                      onValueChange={v => set({model: v})}
                      groups={[
                        {
                          options: models.map(m => ({
                            value: m.id,
                            label: m.name,
                            description: m.providerName,
                          })),
                        },
                      ]}
                    />
                  </SettingsRow>
                )}
                <SettingsRow
                  title="Makes other bots"
                  description="Sets up a new bot when its job calls for one, asking you first unless it may act without asking. Off: only when you ask it to."
                >
                  <Switch
                    checked={d.canCreateBots}
                    onCheckedChange={canCreateBots => set({canCreateBots})}
                    aria-label="Makes other bots"
                  />
                </SettingsRow>
                <SettingsRow
                  title="Mute notifications"
                  description="Silences desktop banners and finish chimes from this bot. Unread dots stay."
                >
                  <Switch
                    checked={d.muted}
                    onCheckedChange={muted => set({muted})}
                    aria-label="Mute notifications"
                  />
                </SettingsRow>
                {d.folders.map(f => (
                  <SettingsRow key={f} title="Also works in" description={f}>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`Stop working in ${f}`}
                      onClick={() =>
                        set({folders: d.folders.filter(x => x !== f)})
                      }
                    >
                      <Trash2Icon size={14} />
                    </Button>
                  </SettingsRow>
                ))}
              </SettingsCard>
            </SettingsSection>

            {!isNew && (
              <SettingsSection
                title="Standing answers"
                hint={`Actions ${existing.name} may always take, or never, without asking. For ${existing.name} only.`}
              >
                <SettingsCard>
                  {d.rules.length === 0 && (
                    <SettingsRow
                      title="None yet"
                      description={`Choose “Always allow” when ${existing.name} asks to add one.`}
                    />
                  )}
                  {d.rules.map((r, i) => (
                    <SettingsRow
                      key={JSON.stringify(r.match)}
                      title={describeRule(r)}
                    >
                      <div className="flex items-center gap-1">
                        <SettingsSelect
                          small
                          label={
                            r.decision === 'allow' ? 'Just do it' : 'Never'
                          }
                          value={r.decision}
                          onValueChange={v =>
                            set({
                              rules: d.rules.map((x, j) =>
                                j === i
                                  ? {
                                      ...x,
                                      decision: v as PermissionRule['decision'],
                                    }
                                  : x,
                              ),
                            })
                          }
                          options={RULE_DECISIONS}
                        />
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          aria-label="Forget this answer"
                          onClick={() =>
                            set({rules: d.rules.filter((_, j) => j !== i)})
                          }
                        >
                          <Trash2Icon size={14} />
                        </Button>
                      </div>
                    </SettingsRow>
                  ))}
                </SettingsCard>
              </SettingsSection>
            )}
          </TabsContent>

          <TabsContent value="automations" keepMounted>
            <SettingsSection
              title="Automations"
              hint="Runs while Boxy is open. When you return, it checks for missed events where the app supports it."
              className="border-t-0"
            >
              <SettingsCard>
                {!d.routines.length && !d.triggers.length && (
                  <SettingsRow
                    title="What should I do automatically?"
                    description="Try “Every Monday, summarise my open pull requests” or “When a thread fails, tell me why.”"
                  />
                )}
                {d.routines.map((r, i) => {
                  const saved = existing?.routines.find(x => x.id === r.id);

                  return (
                    <RoutineRow
                      key={r.id ?? `new-${i}`}
                      routine={r}
                      onChange={next =>
                        set({
                          routines: d.routines.map((x, j) =>
                            j === i ? next : x,
                          ),
                        })
                      }
                      onRemove={() =>
                        set({routines: d.routines.filter((_, j) => j !== i)})
                      }
                      onRun={() => r.id && onRunRoutine?.(r.id)}
                      cantRun={cantRun(r)}
                      lastRunAt={saved?.lastRunAt}
                    />
                  );
                })}
                {d.triggers.map((t, i) => {
                  const saved = existing?.triggers?.find(x => x.id === t.id);

                  return (
                    <TriggerRow
                      key={t.id ?? `new-${i}`}
                      trigger={t}
                      health={saved?.health}
                      projects={projects}
                      mods={mods}
                      modEventDisplay={modEventDisplay}
                      {...(saved && {
                        fired: {count: saved.fired, lastAt: saved.lastFiredAt},
                      })}
                      onChange={next =>
                        set({
                          triggers: d.triggers.map((x, j) =>
                            j === i ? next : x,
                          ),
                        })
                      }
                      onRemove={() =>
                        set({triggers: d.triggers.filter((_, j) => j !== i)})
                      }
                    />
                  );
                })}
              </SettingsCard>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    set({
                      triggers: [
                        ...d.triggers,
                        {
                          when: {
                            source: 'loop',
                            event: 'thread.finished',
                            match: {status: ['failed']},
                          },
                          prompt: '',
                          enabled: true,
                        },
                      ],
                    })
                  }
                >
                  <PlusIcon size={12} /> Add trigger
                </Button>
                {existing && d === initial ? (
                  <AutomationRequest bot={existing} openChat={onCancel} />
                ) : (
                  <span className="type-caption text-muted-ink">
                    {isNew
                      ? 'Or ask this bot in chat after creating it.'
                      : 'Save your changes before asking in chat.'}
                  </span>
                )}
              </div>
            </SettingsSection>
          </TabsContent>

          <TabsContent value="apps" keepMounted>
            <SettingsSection
              title="Apps it can use"
              hint="The browser and the connected apps it may use, and how far it may go in each."
              className="border-t-0"
            >
              <SettingsCard>
                <BrowserRow
                  value={accessIn(d.access, BROWSER_APP)}
                  onChange={v => set({access: {...d.access, [BROWSER_APP]: v}})}
                />
                {servers.length === 0 && (
                  <SettingsRow
                    className="border-t border-hairline-soft"
                    title="No apps connected yet"
                    description="Connect them in Settings → MCP servers."
                  />
                )}
                {servers.map(s => (
                  <ServerRow
                    key={s.name}
                    server={s}
                    actions={serverRowActions(s, run, () => {})}
                    canSaveSecrets={mcp?.canSaveSecrets}
                    signInFile={mcp ? signInFileOf(mcp, send) : undefined}
                    idleHint="Connects when the bot needs it"
                    trailing={
                      <AccessPicker
                        app={s.name}
                        value={
                          d.mcpServers.includes(s.name)
                            ? (d.access[s.name] ?? 'ask')
                            : 'off'
                        }
                        onChange={v =>
                          set(
                            v === 'off'
                              ? {
                                  mcpServers: d.mcpServers.filter(
                                    n => n !== s.name,
                                  ),
                                }
                              : {
                                  mcpServers: d.mcpServers.includes(s.name)
                                    ? d.mcpServers
                                    : [...d.mcpServers, s.name],
                                  access: {...d.access, [s.name]: v},
                                },
                          )
                        }
                      />
                    }
                  />
                ))}
              </SettingsCard>
            </SettingsSection>
          </TabsContent>
        </Tabs>

        <PageActions
          data-sticky-footer
          className="sticky bottom-0 z-10 -mx-10 mt-auto bg-surface px-10 py-4 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-6 before:bg-linear-to-t before:from-surface max-md:-mx-4 max-md:px-4"
        >
          {existing && (
            <Button
              variant="ghost"
              className="mr-auto text-danger"
              onClick={() => onDelete(existing)}
            >
              Delete bot
            </Button>
          )}
          {saveError && (
            <p
              role="alert"
              className="max-h-24 min-w-0 overflow-auto self-center type-small wrap-anywhere text-danger"
            >
              {saveError}
            </p>
          )}
          <Button variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
          <Button disabled={!canSave || saving} onClick={() => void save()}>
            {isNew ? 'Create bot' : 'Save'}
          </Button>
        </PageActions>
      </PageBody>
      {existing ? (
        <BotShareDialog
          bot={dialogOpen ? existing : null}
          onClose={() => setDialogOpen(false)}
        />
      ) : (
        <BotImportDialog
          open={dialogOpen}
          onOpenChange={setDialogOpen}
          onImport={(bot, warnings) => {
            setSaveError('');
            setD(toDraft(undefined, taken, bot));
            setImportWarnings(warnings);
            setTab('general');
          }}
        />
      )}
    </Page>
  );
}
