import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BellIcon,
  BlocksIcon,
  BrainIcon,
  CalendarClockIcon,
  CheckCircle2Icon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FileCode2Icon,
  GitPullRequestIcon,
  GlobeIcon,
  HandIcon,
  LayoutDashboardIcon,
  LockIcon,
  MessageCircleIcon,
  MessageSquareIcon,
  MonitorIcon,
  PlugIcon,
  RotateCwIcon,
  SmartphoneIcon,
  SparklesIcon,
  TerminalIcon,
  TimerIcon,
  UsersIcon,
  Volume2Icon,
  WorkflowIcon,
  ZapIcon,
} from 'lucide-react';
import {useState} from 'react';
import {
  siFigma,
  siGmail,
  siGooglecalendar,
  siGoogledrive,
  siLinear,
  siNotion,
  type SimpleIcon,
} from 'simple-icons';

import {Switch} from '@/components/ui/switch';
import {BotFace} from '@/features/bots/bot-face';
import {botColor} from '@/features/bots/bot-palette';
import {RunCard, RunMark} from '@/features/threads/started-card';
import {ViewCard} from '@/features/views/view-card';
import {cn} from '@/lib/utils';

import type {FeatureId} from './showcase-features';

function BrandGlyph({icon, className}: {icon: SimpleIcon; className?: string}) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden
      className={cn('size-3.5 shrink-0', className)}
      fill="currentColor"
    >
      <path d={icon.path} />
    </svg>
  );
}

/**
 * Real `ViewCard` spec validated against `viewCatalog`.
 * Two distinct chart tabs: Revenue (line chart) first, Support (bar chart) second.
 */
const SAMPLE_VIEW_INPUT = {
  title: 'Weekly pulse',
  icon: 'chart',
  meta: 'Last 6 months',
  source: 'Stripe · Linear',
  spec: {
    root: 'tabs',
    elements: {
      tabs: {
        type: 'Tabs',
        props: {
          tabs: [
            {label: 'Revenue', value: '$48.2k'},
            {label: 'Support', value: '14m avg'},
          ],
          selected: 0,
        },
        children: ['revenueStack', 'supportStack'],
      },
      revenueStack: {
        type: 'Stack',
        props: {},
        children: ['revStats', 'revChart'],
      },
      revStats: {
        type: 'Stats',
        props: {
          items: [
            {label: 'MRR', value: '$48.2k', change: '+22%', good: true},
            {label: 'Net expansion', value: '116%', change: '+4%', good: true},
            {label: 'Churn', value: '1.4%', change: '-0.3%', good: true},
          ],
        },
      },
      revChart: {
        type: 'Chart',
        props: {
          type: 'line',
          values: [34, 37, 39, 43, 45, 48.2],
          labels: ['Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
          good: true,
        },
      },
      supportStack: {
        type: 'Stack',
        props: {},
        children: ['supportStats', 'supportChart'],
      },
      supportStats: {
        type: 'Stats',
        props: {
          items: [
            {label: 'First reply', value: '14m', change: '-6m', good: true},
            {label: 'Resolved', value: '312', change: '+19%', good: true},
            {label: 'CSAT', value: '98%', change: '+1.2%', good: true},
          ],
        },
      },
      supportChart: {
        type: 'Chart',
        props: {
          type: 'bar',
          values: [42, 58, 51, 64, 55, 42],
          labels: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
          good: true,
        },
      },
    },
  },
};

function StageToggle({
  options,
  value,
  onChange,
  size = 'sm',
}: {
  options: {value: string; label: string; icon?: typeof SparklesIcon}[];
  value: string;
  onChange: (v: string) => void;
  size?: 'sm' | 'md';
}) {
  return (
    <div className="inline-flex items-center gap-0.5 rounded-lg border border-hairline-soft bg-surface p-0.5">
      {options.map(opt => {
        const Icon = opt.icon;

        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex items-center justify-center rounded-md font-medium transition-colors',
              size === 'md'
                ? 'gap-1.5 px-3 py-1.5 text-[12px]'
                : 'gap-1 px-2.5 py-1 text-[11px]',
              value === opt.value
                ? 'bg-ink text-canvas'
                : 'text-muted-ink hover:text-ink',
            )}
          >
            {Icon && (
              <Icon
                className={cn(
                  'shrink-0',
                  size === 'md' ? 'size-3.5' : 'size-3',
                )}
              />
            )}
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

interface NotificationItem {
  id: string;
  group: 'Mentions' | 'Updates';
  actor: string;
  title: string;
  detail: string;
  time: string;
  unread: boolean;
}

type DiagramNodeId = 'client' | 'auth' | 'billing' | 'stripe' | 'webhook';

const DIAGRAM_NODES: Record<
  DiagramNodeId,
  {
    label: string;
    sub: string;
    detail: string;
    x: number;
    y: number;
    w: number;
    accent: string;
  }
> = {
  client: {
    label: 'Client',
    sub: 'POST /checkout',
    detail: 'Submits plan choice with idempotency key from the browser.',
    x: 16,
    y: 74,
    w: 98,
    accent: '#94a3b8',
  },
  auth: {
    label: 'Auth guard',
    sub: 'verify JWT',
    detail: 'Validates session token and checks workspace billing role.',
    x: 146,
    y: 74,
    w: 98,
    accent: '#38bdf8',
  },
  billing: {
    label: 'Billing API',
    sub: 'create intent',
    detail: 'Creates pending invoice row and opens a Stripe PaymentIntent.',
    x: 276,
    y: 74,
    w: 102,
    accent: '#a78bfa',
  },
  stripe: {
    label: 'Stripe',
    sub: 'charge card',
    detail: 'Processes payment and emits payment_intent.succeeded.',
    x: 416,
    y: 22,
    w: 108,
    accent: '#34d399',
  },
  webhook: {
    label: 'Webhook',
    sub: 'unlock plan',
    detail: 'Verifies signature, marks invoice paid, and upgrades seats.',
    x: 416,
    y: 126,
    w: 108,
    accent: '#fbbf24',
  },
};

const MERMAID_SOURCE = `flowchart LR
  Client[Client<br/>POST /checkout] -->|JWT| Auth[Auth guard]
  Auth -->|ok| Billing[Billing API]
  Billing -->|charge| Stripe[Stripe]
  Stripe -.->|paid event| Webhook[Webhook<br/>unlock plan]
  Webhook -->|sync| Billing`;

const INITIAL_NOTIFICATIONS: NotificationItem[] = [
  {
    id: 'n1',
    group: 'Mentions',
    actor: 'HL',
    title: 'Hannah mentioned you in #design-review',
    detail: 'Can we test the compact width before merging?',
    time: '2m',
    unread: true,
  },
  {
    id: 'n2',
    group: 'Mentions',
    actor: 'MR',
    title: 'Marcus requested your review on PR #418',
    detail: 'Refactor keyboard shortcuts for tab switcher',
    time: '18m',
    unread: true,
  },
  {
    id: 'n3',
    group: 'Updates',
    actor: 'CI',
    title: 'Nightly preview deployed to staging',
    detail: 'Build #892 · all 14 checks passed',
    time: '1h',
    unread: false,
  },
];

/** Realistic interactive stage for each feature, built with Loop's real card language. */
export function ShowcaseStage({id}: {id: FeatureId}) {
  const [botMode, setBotMode] = useState<'spawn' | 'team' | 'trigger'>('spawn');
  const [expandedToolStep, setExpandedToolStep] = useState<string>('');
  const [activeTrigger, setActiveTrigger] = useState<
    'finished' | 'commit' | 'needs-user'
  >('finished');

  const [visualMode, setVisualMode] = useState<
    'prototypes' | 'diagrams' | 'views'
  >('prototypes');

  const [diagramView, setDiagramView] = useState<'diagram' | 'source'>(
    'diagram',
  );

  const [activeDiagramNode, setActiveDiagramNode] =
    useState<DiagramNodeId>('billing');

  const [protoVariant, setProtoVariant] = useState<'grouped' | 'feed'>(
    'grouped',
  );

  const [protoWidth, setProtoWidth] = useState<'desktop' | 'compact'>(
    'desktop',
  );

  const [notifFilter, setNotifFilter] = useState<'all' | 'unread'>('all');
  const [notifications, setNotifications] = useState<NotificationItem[]>(
    INITIAL_NOTIFICATIONS,
  );

  const [workspaceTab, setWorkspaceTab] = useState<
    'browser' | 'terminal' | 'review'
  >('browser');

  const [browserMode, setBrowserMode] = useState<'agent' | 'takeover'>('agent');
  const [selectedInvoice, setSelectedInvoice] = useState<string>('INV-4092');
  const [terminalTab, setTerminalTab] = useState<'tests' | 'server'>('tests');
  const [annotationSent, setAnnotationSent] = useState(false);
  const [memoryState, setMemoryState] = useState<
    'pending' | 'saved' | 'dismissed'
  >('pending');

  const [modEnabled, setModEnabled] = useState(true);
  const [deployChecks, setDeployChecks] = useState<Record<string, boolean>>({
    tests: true,
    migrations: true,
    notes: false,
  });

  const toggleNotificationRead = (notifId: string) => {
    setNotifications(prev =>
      prev.map(n => (n.id === notifId ? {...n, unread: !n.unread} : n)),
    );
  };

  const unreadNotifications = notifications.filter(n => n.unread).length;
  const visibleNotifications =
    notifFilter === 'unread'
      ? notifications.filter(n => n.unread)
      : notifications;

  switch (id) {
    case 'bots-team':
      return (
        <div className="flex h-full w-full flex-col gap-2.5 p-4 sm:p-5">
          <div className="flex shrink-0 items-center justify-center">
            <StageToggle
              size="md"
              value={botMode}
              onChange={v => setBotMode(v as 'team' | 'spawn' | 'trigger')}
              options={[
                {value: 'spawn', label: 'Threads', icon: MessageSquareIcon},
                {value: 'team', label: 'Bot teams', icon: UsersIcon},
                {value: 'trigger', label: 'Triggers', icon: ZapIcon},
              ]}
            />
          </div>

          {botMode === 'team' ? (
            <div className="flex flex-1 flex-col justify-center gap-3 px-2 animate-in fade-in duration-150">
              <div className="flex items-center justify-between gap-2 text-[11.5px] text-muted-soft">
                <div className="flex min-w-0 items-center gap-2">
                  <BotFace
                    face="citrus"
                    shape="cushion"
                    mood="working"
                    size={22}
                    seed="weekly-digest"
                  />
                  <span className="font-medium text-ink">Weekly Digest</span>
                  <span>asked</span>
                  <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                    <BotFace
                      face="lagoon"
                      shape="orb"
                      mood="done"
                      size={16}
                      seed="customer-inbox"
                    />
                    Customer Inbox
                  </span>
                </div>
                <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-hairline-soft bg-surface px-2 py-0.5 text-[10px] text-muted-soft">
                  <CalendarClockIcon className="size-2.5" /> Every Friday
                </span>
              </div>

              <div className="flex items-start gap-2.5">
                <span className="mt-1 shrink-0">
                  <BotFace
                    face="lagoon"
                    shape="orb"
                    mood="done"
                    size={22}
                    seed="customer-inbox"
                  />
                </span>
                <div
                  className="max-w-[86%] rounded-2xl px-3.5 py-2.5 text-[12px] leading-relaxed text-ink"
                  style={{
                    backgroundColor: `color-mix(in srgb, ${botColor('lagoon')} 12%, var(--color-surface))`,
                    border: `1px solid color-mix(in srgb, ${botColor('lagoon')} 24%, transparent)`,
                  }}
                >
                  <div className="mb-0.5 text-[10.5px] font-medium text-muted-ink">
                    Customer Inbox → Weekly Digest
                  </div>
                  4 emails and 2 Slack threads asked about invoice receipts this
                  week. Top customer question by far.
                </div>
              </div>

              <div className="flex items-center gap-2 pl-7 text-[11.5px] text-muted-soft">
                <span className="font-medium text-ink">Weekly Digest</span>
                <span>handed off to</span>
                <span className="inline-flex items-center gap-1.5 font-medium text-ink">
                  <BotFace
                    face="iris"
                    shape="puff"
                    mood="done"
                    size={16}
                    seed="docs-writer"
                  />
                  Docs Writer
                </span>
              </div>

              <div className="flex items-start justify-end gap-2.5">
                <div
                  className="max-w-[86%] rounded-2xl px-3.5 py-2.5 text-[12px] leading-relaxed text-ink"
                  style={{
                    backgroundColor: `color-mix(in srgb, ${botColor('iris')} 12%, var(--color-surface))`,
                    border: `1px solid color-mix(in srgb, ${botColor('iris')} 24%, transparent)`,
                  }}
                >
                  <div className="mb-0.5 text-[10.5px] font-medium text-muted-ink">
                    Docs Writer → Weekly Digest &amp; Customer Inbox
                  </div>
                  Added a short invoice receipt guide to the Help Center and
                  shared the link so Customer Inbox can reply with it.
                </div>
                <span className="mt-1 shrink-0">
                  <BotFace
                    face="iris"
                    shape="puff"
                    mood="done"
                    size={22}
                    seed="docs-writer"
                  />
                </span>
              </div>
            </div>
          ) : botMode === 'spawn' ? (
            <div className="flex flex-1 flex-col justify-center gap-3.5 px-2 animate-in fade-in duration-150">
              <div className="ml-auto max-w-[88%] rounded-2xl border border-hairline-soft bg-surface px-4 py-2.5 text-[12px] leading-relaxed text-ink">
                Pull ENG-418 from Linear, fix the checkout retry bug, run tests,
                and log it in Notion
              </div>

              <div className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
                <div className="divide-y divide-hairline-soft">
                  {[
                    {
                      id: 'linear',
                      icon: (
                        <BrandGlyph
                          icon={siLinear}
                          className="size-3.5 text-muted-ink"
                        />
                      ),
                      title: 'Linear',
                      subtitle: 'Get issue ENG-418',
                      meta: 'MCP',
                      output:
                        '“Checkout retry can double-submit on slow networks” · High priority',
                    },
                    {
                      id: 'edit',
                      icon: (
                        <FileCode2Icon className="size-3.5 shrink-0 text-muted-ink" />
                      ),
                      title: 'Edit files',
                      subtitle: 'checkout-client.ts, retry.test.ts',
                      meta: '+24 -9',
                      output:
                        '+ const key = existingKey ?? createIdempotencyKey();',
                    },
                    {
                      id: 'test',
                      icon: (
                        <TerminalIcon className="size-3.5 shrink-0 text-muted-ink" />
                      ),
                      title: 'Run tests',
                      subtitle: 'pnpm test checkout',
                      meta: '14 passed',
                      output:
                        '✓ reuses idempotency key across retries (18ms) · 14/14 passing',
                    },
                    {
                      id: 'notion',
                      icon: (
                        <BrandGlyph
                          icon={siNotion}
                          className="size-3.5 text-muted-ink"
                        />
                      ),
                      title: 'Notion',
                      subtitle: 'Append to Q4 Release Notes',
                      meta: 'MCP',
                      output:
                        'Logged ENG-418 fix under Billing & Checkout → Ready for release',
                    },
                  ].map(step => {
                    const open = expandedToolStep === step.id;

                    return (
                      <div key={step.id}>
                        <button
                          type="button"
                          onClick={() =>
                            setExpandedToolStep(open ? '' : step.id)
                          }
                          className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-floor-hover"
                        >
                          <RunMark state="done" />
                          {step.icon}
                          <span className="shrink-0 text-[12px] font-medium text-ink">
                            {step.title}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-ink">
                            {step.subtitle}
                          </span>
                          <span className="shrink-0 rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted-soft">
                            {step.meta}
                          </span>
                          {open ? (
                            <ChevronDownIcon className="size-3 shrink-0 text-muted-soft" />
                          ) : (
                            <ChevronRightIcon className="size-3 shrink-0 text-muted-soft" />
                          )}
                        </button>
                        {open && (
                          <div className="border-t border-hairline-soft bg-canvas px-3.5 py-1.5 font-mono text-[11px] text-muted-ink">
                            {step.output}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex flex-col gap-2 rounded-xl border border-hairline-soft bg-surface px-4 py-3 text-[12px] leading-relaxed text-muted-ink">
                <div>
                  <span className="font-medium text-ink">Done:</span> Reused the
                  idempotency key across retries in{' '}
                  <span className="font-mono text-[11px] text-ink">
                    checkout-client.ts
                  </span>
                  . All 14 tests pass and Q4 Release Notes is updated.
                </div>
                <div className="flex items-center gap-1.5 text-[11px] text-muted-soft">
                  <CalendarClockIcon className="size-3 shrink-0" />
                  <span>
                    Scheduled follow-up: check checkout errors tomorrow at 9:00
                    AM
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 flex-col justify-center gap-3 px-2 animate-in fade-in duration-150">
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {(
                  [
                    {id: 'finished', label: 'When a thread finishes'},
                    {id: 'commit', label: 'When a commit is made'},
                    {id: 'needs-user', label: 'When a thread needs you'},
                  ] as const
                ).map(item => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActiveTrigger(item.id)}
                    className={cn(
                      'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition-colors',
                      activeTrigger === item.id
                        ? 'border-hairline bg-surface-card font-medium text-ink'
                        : 'border-hairline-soft bg-surface text-muted-ink hover:text-ink',
                    )}
                  >
                    <ZapIcon className="size-3 shrink-0" />
                    {item.label}
                  </button>
                ))}
              </div>

              {(() => {
                const triggerExample =
                  activeTrigger === 'commit'
                    ? {
                        eventTitle: 'fix: reuse checkout idempotency key',
                        eventMeta: 'Commit on main · matched trigger',
                        botName: 'Release Notes',
                        botFace: 'iris' as const,
                        botShape: 'puff' as const,
                        botSeed: 'release-notes',
                        botRole: 'Drafts changelog entries from new commits',
                        result:
                          'Added a customer-facing note to the Q4 changelog draft and linked commit a3f91c2.',
                      }
                    : activeTrigger === 'needs-user'
                      ? {
                          eventTitle: 'Vendor contract review',
                          eventMeta: 'Waiting for your reply · matched trigger',
                          botName: 'Focus Helper',
                          botFace: 'citrus' as const,
                          botShape: 'cushion' as const,
                          botSeed: 'focus-helper',
                          botRole: 'Summarizes blockers so nothing stalls',
                          result:
                            'Sent a 2-line Slack ping with the exact question waiting for your OK.',
                        }
                      : {
                          eventTitle: 'Customer interview notes (8 calls)',
                          eventMeta: 'Thread finished · matched trigger',
                          botName: 'Notes Archiver',
                          botFace: 'moss' as const,
                          botShape: 'drop' as const,
                          botSeed: 'notes-archiver',
                          botRole: 'Files takeaways from finished threads',
                          result:
                            'Added 3 key customer takeaways to Notion → Weekly Insights and linked the thread.',
                        };

                return (
                  <div className="flex flex-col gap-2.5">
                    <div className="flex items-center gap-2.5 rounded-xl border border-hairline-soft bg-surface px-4 py-2.5 text-[12px]">
                      <RunMark state="done" />
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium text-ink">
                          {triggerExample.eventTitle}
                        </div>
                        <div className="text-[11px] text-muted-soft">
                          {triggerExample.eventMeta}
                        </div>
                      </div>
                      <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-hairline-soft bg-surface-card px-2 py-0.5 text-[10px] font-medium text-ink">
                        <ZapIcon className="size-2.5" /> Triggered
                      </span>
                    </div>

                    <div className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
                      <div className="flex items-center gap-2.5 px-4 py-2.5">
                        <BotFace
                          face={triggerExample.botFace}
                          shape={triggerExample.botShape}
                          mood="done"
                          size={24}
                          seed={triggerExample.botSeed}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 text-[12.5px] font-medium text-ink">
                            <span>{triggerExample.botName}</span>
                            <span className="text-[11px] font-normal text-muted-soft">
                              · woken automatically
                            </span>
                          </div>
                          <div className="text-[11px] text-muted-soft">
                            {triggerExample.botRole}
                          </div>
                        </div>
                      </div>
                      <div className="mx-2.5 mb-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3.5 py-2.5 text-[12px] leading-relaxed text-muted-ink">
                        {triggerExample.result}
                      </div>
                    </div>
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      );

    case 'apps':
      return (
        <div className="flex h-full w-full flex-col justify-center gap-3 p-5 sm:p-6">
          <div className="ml-auto max-w-[88%] rounded-2xl border border-hairline-soft bg-surface px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink">
            Check{' '}
            <span className="inline-flex items-center gap-1 rounded-md border border-hairline-soft bg-surface-card px-1.5 py-0.5 text-[11.5px] font-medium">
              <BrandGlyph icon={siGmail} className="size-3" />
              Gmail
            </span>{' '}
            for Q4 launch notes, update{' '}
            <span className="inline-flex items-center gap-1 rounded-md border border-hairline-soft bg-surface-card px-1.5 py-0.5 text-[11.5px] font-medium">
              <BrandGlyph icon={siNotion} className="size-3" />
              Notion
            </span>{' '}
            and hold 30m on{' '}
            <span className="inline-flex items-center gap-1 rounded-md border border-hairline-soft bg-surface-card px-1.5 py-0.5 text-[11.5px] font-medium">
              <BrandGlyph icon={siGooglecalendar} className="size-3" />
              Calendar
            </span>
          </div>

          <RunCard
            icon={<PlugIcon size={14} />}
            label="3 connected apps"
            progress="done · 1.8s"
          >
            <div className="divide-y divide-hairline-soft">
              {[
                {
                  icon: siGmail,
                  app: 'Gmail',
                  action: 'Found thread "Q4 Launch Milestones" (4 messages)',
                },
                {
                  icon: siNotion,
                  app: 'Notion',
                  action: 'Updated Team Hub → Q4 Launch Checklist',
                },
                {
                  icon: siGooglecalendar,
                  app: 'Calendar',
                  action: 'Booked Thu 2:00 PM · Launch sign-off',
                },
              ].map(row => (
                <div
                  key={row.app}
                  className="flex items-center gap-2.5 px-3 py-2 text-[12px]"
                >
                  <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-hairline-soft bg-surface-card text-ink">
                    <BrandGlyph icon={row.icon} className="size-3" />
                  </span>
                  <span className="font-medium text-ink">{row.app}</span>
                  <span className="min-w-0 flex-1 truncate text-muted-soft">
                    {row.action}
                  </span>
                  <CheckIcon className="size-3.5 shrink-0 text-muted-soft" />
                </div>
              ))}
            </div>
          </RunCard>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-soft">
            <span>Also connects:</span>
            {[
              {name: 'Linear', icon: siLinear},
              {name: 'Drive', icon: siGoogledrive},
              {name: 'Figma', icon: siFigma},
            ].map(a => (
              <span
                key={a.name}
                className="inline-flex items-center gap-1 rounded-full border border-hairline-soft bg-surface px-2 py-0.5 text-muted-ink"
              >
                <BrandGlyph icon={a.icon} className="size-2.5" />
                {a.name}
              </span>
            ))}
          </div>
        </div>
      );

    case 'prototypes':
      return (
        <div className="flex h-full w-full flex-col gap-2.5 p-4 sm:p-5">
          <div className="flex shrink-0 items-center justify-center">
            <StageToggle
              size="md"
              value={visualMode}
              onChange={v =>
                setVisualMode(v as 'prototypes' | 'diagrams' | 'views')
              }
              options={[
                {value: 'prototypes', label: 'Prototypes', icon: SparklesIcon},
                {value: 'diagrams', label: 'Diagrams', icon: WorkflowIcon},
                {
                  value: 'views',
                  label: 'Rich views',
                  icon: LayoutDashboardIcon,
                },
              ]}
            />
          </div>

          {visualMode === 'views' ? (
            <div className="flex flex-1 items-center justify-center animate-in fade-in duration-150">
              <div className="w-full max-w-[560px]">
                <ViewCard callId="showcase-view" input={SAMPLE_VIEW_INPUT} />
              </div>
            </div>
          ) : visualMode === 'diagrams' ? (
            <div className="flex flex-1 flex-col justify-center gap-2.5 animate-in fade-in duration-150">
              <div className="ml-auto max-w-[90%] rounded-2xl border border-hairline-soft bg-surface px-3.5 py-2 text-[12px] leading-snug text-ink">
                Map how a checkout request flows through auth, billing, and
                webhooks
              </div>

              <div className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
                <div className="flex items-center justify-between gap-2 border-b border-hairline-soft px-3.5 py-2">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-ink">
                    <WorkflowIcon className="size-3.5 text-muted-ink" />
                    <span>Checkout request flow</span>
                    <span className="rounded bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted-soft">
                      mermaid
                    </span>
                  </div>
                  <StageToggle
                    value={diagramView}
                    onChange={v => setDiagramView(v as 'diagram' | 'source')}
                    options={[
                      {value: 'diagram', label: 'Diagram'},
                      {value: 'source', label: 'Source'},
                    ]}
                  />
                </div>

                {diagramView === 'source' ? (
                  <pre className="h-[222px] overflow-auto bg-canvas p-4 font-mono text-[11.5px] leading-relaxed text-ink">
                    {MERMAID_SOURCE}
                  </pre>
                ) : (
                  <div className="flex h-[222px] items-center justify-center bg-canvas px-3 py-2">
                    <svg
                      viewBox="8 12 524 172"
                      className="h-full w-full max-w-[560px] select-none"
                      role="img"
                      aria-label="Checkout request Mermaid flowchart"
                    >
                      <defs>
                        <marker
                          id="mermaid-arrow"
                          viewBox="0 0 10 10"
                          refX="8"
                          refY="5"
                          markerWidth="6"
                          markerHeight="6"
                          orient="auto-start-reverse"
                        >
                          <path
                            d="M 1 1.5 L 8.5 5 L 1 8.5 z"
                            fill="currentColor"
                            className="text-muted-soft"
                          />
                        </marker>
                      </defs>

                      <path
                        d="M 114 97 L 144 97"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        className="text-muted-soft"
                        markerEnd="url(#mermaid-arrow)"
                      />
                      <text
                        x="129"
                        y="89"
                        textAnchor="middle"
                        className="fill-muted-soft font-mono text-[9px]"
                      >
                        JWT
                      </text>

                      <path
                        d="M 244 97 L 274 97"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        className="text-muted-soft"
                        markerEnd="url(#mermaid-arrow)"
                      />
                      <text
                        x="259"
                        y="89"
                        textAnchor="middle"
                        className="fill-muted-soft font-mono text-[9px]"
                      >
                        ok
                      </text>

                      <path
                        d="M 378 86 C 396 86, 396 45, 414 45"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        className="text-muted-soft"
                        markerEnd="url(#mermaid-arrow)"
                      />
                      <text
                        x="388"
                        y="46"
                        textAnchor="end"
                        className="fill-muted-soft font-mono text-[9px]"
                      >
                        charge
                      </text>

                      <path
                        d="M 470 68 L 470 124"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        strokeDasharray="4 3"
                        className="text-muted-soft"
                        markerEnd="url(#mermaid-arrow)"
                      />
                      <text
                        x="478"
                        y="99"
                        textAnchor="start"
                        className="fill-muted-soft font-mono text-[9px]"
                      >
                        paid
                      </text>

                      <path
                        d="M 416 149 C 396 149, 396 108, 380 108"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="1.5"
                        className="text-muted-soft"
                        markerEnd="url(#mermaid-arrow)"
                      />
                      <text
                        x="388"
                        y="153"
                        textAnchor="end"
                        className="fill-muted-soft font-mono text-[9px]"
                      >
                        sync
                      </text>

                      {(
                        Object.entries(DIAGRAM_NODES) as [
                          DiagramNodeId,
                          (typeof DIAGRAM_NODES)[DiagramNodeId],
                        ][]
                      ).map(([id, node]) => {
                        const selected = activeDiagramNode === id;

                        return (
                          <g
                            key={id}
                            onClick={() => setActiveDiagramNode(id)}
                            className="cursor-pointer"
                          >
                            <rect
                              x={node.x}
                              y={node.y}
                              width={node.w}
                              height={46}
                              rx={10}
                              className={cn(
                                'transition-colors',
                                selected ? 'fill-selected' : 'fill-surface',
                              )}
                              stroke={
                                selected ? node.accent : 'var(--color-hairline)'
                              }
                              strokeWidth={selected ? 1.75 : 1}
                            />
                            <circle
                              cx={node.x + 12}
                              cy={node.y + 17}
                              r={3}
                              fill={node.accent}
                            />
                            <text
                              x={node.x + 21}
                              y={node.y + 20.5}
                              className="fill-ink text-[11px] font-medium"
                            >
                              {node.label}
                            </text>
                            <text
                              x={node.x + 12}
                              y={node.y + 36}
                              className="fill-muted-soft font-mono text-[9.5px]"
                            >
                              {node.sub}
                            </text>
                          </g>
                        );
                      })}
                    </svg>
                  </div>
                )}

                <div className="flex items-center justify-between gap-2 border-t border-hairline-soft bg-surface px-3.5 py-2 text-[11px]">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{
                        backgroundColor:
                          DIAGRAM_NODES[activeDiagramNode].accent,
                      }}
                    />
                    <span className="shrink-0 font-medium text-ink">
                      {DIAGRAM_NODES[activeDiagramNode].label}
                    </span>
                    <span className="truncate text-muted-ink">
                      {DIAGRAM_NODES[activeDiagramNode].detail}
                    </span>
                  </div>
                  <span className="shrink-0 text-[10px] text-muted-soft">
                    Click a node
                  </span>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 flex-col justify-center gap-2.5 animate-in fade-in duration-150">
              <div className="ml-auto max-w-[90%] rounded-2xl border border-hairline-soft bg-surface px-3.5 py-2 text-[12px] leading-snug text-ink">
                Show me two versions of the notification popover so we can
                compare them
              </div>

              <div className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline-soft px-3.5 py-2">
                  <div className="flex items-center gap-2 text-[12px] font-medium text-ink">
                    <SparklesIcon className="size-3.5 text-muted-ink" />
                    <span>Notification popover</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <StageToggle
                      value={protoVariant}
                      onChange={v => setProtoVariant(v as 'grouped' | 'feed')}
                      options={[
                        {value: 'grouped', label: 'A: Grouped'},
                        {value: 'feed', label: 'B: Feed'},
                      ]}
                    />
                    <div className="inline-flex items-center rounded-lg border border-hairline-soft bg-surface p-0.5">
                      <button
                        type="button"
                        aria-label="Desktop width"
                        onClick={() => setProtoWidth('desktop')}
                        className={cn(
                          'inline-flex size-6 items-center justify-center rounded-md transition-colors',
                          protoWidth === 'desktop'
                            ? 'bg-selected text-ink'
                            : 'text-muted-soft hover:text-ink',
                        )}
                      >
                        <MonitorIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        aria-label="Compact width"
                        onClick={() => setProtoWidth('compact')}
                        className={cn(
                          'inline-flex size-6 items-center justify-center rounded-md transition-colors',
                          protoWidth === 'compact'
                            ? 'bg-selected text-ink'
                            : 'text-muted-soft hover:text-ink',
                        )}
                      >
                        <SmartphoneIcon className="size-3.5" />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="flex h-[264px] justify-center overflow-y-auto bg-canvas">
                  <div
                    className={cn(
                      'flex w-full flex-col bg-surface transition-all duration-200 animate-in fade-in',
                      protoWidth === 'compact' &&
                        'max-w-[300px] border-x border-hairline-soft',
                    )}
                  >
                    <div
                      className={cn(
                        'flex border-b border-hairline-soft px-3.5 py-2',
                        protoWidth === 'compact'
                          ? 'flex-col gap-2'
                          : 'items-center justify-between gap-2',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <BellIcon className="size-3.5 shrink-0 text-muted-ink" />
                          <span className="text-[12px] font-semibold text-ink">
                            Notifications
                          </span>
                          {protoWidth !== 'compact' && (
                            <div className="inline-flex shrink-0 items-center gap-0.5 rounded-md bg-surface-card p-0.5 text-[10px]">
                              <button
                                type="button"
                                onClick={() => setNotifFilter('all')}
                                className={cn(
                                  'whitespace-nowrap rounded px-1.5 py-0.5 font-medium transition-colors',
                                  notifFilter === 'all'
                                    ? 'bg-selected text-ink'
                                    : 'text-muted-soft hover:text-ink',
                                )}
                              >
                                All
                              </button>
                              <button
                                type="button"
                                onClick={() => setNotifFilter('unread')}
                                className={cn(
                                  'whitespace-nowrap rounded px-1.5 py-0.5 font-medium transition-colors',
                                  notifFilter === 'unread'
                                    ? 'bg-selected text-ink'
                                    : 'text-muted-soft hover:text-ink',
                                )}
                              >
                                Unread ({unreadNotifications})
                              </button>
                            </div>
                          )}
                        </div>
                        {protoWidth === 'compact' && (
                          <button
                            type="button"
                            onClick={() =>
                              unreadNotifications > 0
                                ? setNotifications(prev =>
                                    prev.map(n => ({...n, unread: false})),
                                  )
                                : setNotifications(INITIAL_NOTIFICATIONS)
                            }
                            className="shrink-0 whitespace-nowrap text-[10.5px] text-muted-ink transition-colors hover:text-ink"
                          >
                            {unreadNotifications > 0
                              ? 'Mark all read'
                              : 'Reset'}
                          </button>
                        )}
                      </div>
                      {protoWidth === 'compact' ? (
                        <div className="grid grid-cols-2 gap-0.5 rounded-md bg-surface-card p-0.5 text-[10.5px]">
                          <button
                            type="button"
                            onClick={() => setNotifFilter('all')}
                            className={cn(
                              'whitespace-nowrap rounded py-0.5 font-medium transition-colors',
                              notifFilter === 'all'
                                ? 'bg-selected text-ink'
                                : 'text-muted-soft hover:text-ink',
                            )}
                          >
                            All
                          </button>
                          <button
                            type="button"
                            onClick={() => setNotifFilter('unread')}
                            className={cn(
                              'whitespace-nowrap rounded py-0.5 font-medium transition-colors',
                              notifFilter === 'unread'
                                ? 'bg-selected text-ink'
                                : 'text-muted-soft hover:text-ink',
                            )}
                          >
                            Unread ({unreadNotifications})
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            unreadNotifications > 0
                              ? setNotifications(prev =>
                                  prev.map(n => ({...n, unread: false})),
                                )
                              : setNotifications(INITIAL_NOTIFICATIONS)
                          }
                          className="shrink-0 whitespace-nowrap text-[10.5px] text-muted-ink transition-colors hover:text-ink"
                        >
                          {unreadNotifications > 0 ? 'Mark all read' : 'Reset'}
                        </button>
                      )}
                    </div>

                    {visibleNotifications.length === 0 ? (
                      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 py-8 text-center">
                        <span className="text-[11.5px] text-muted-soft">
                          All caught up
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setNotifications(INITIAL_NOTIFICATIONS)
                          }
                          className="rounded-md border border-hairline-soft bg-surface-card px-2.5 py-1 text-[11px] font-medium text-ink transition-colors hover:bg-floor-hover"
                        >
                          Reset sample
                        </button>
                      </div>
                    ) : protoVariant === 'grouped' ? (
                      <div className="divide-y divide-hairline-soft">
                        {(['Mentions', 'Updates'] as const).map(group => {
                          const groupItems = visibleNotifications.filter(
                            n => n.group === group,
                          );

                          if (groupItems.length === 0) return null;

                          return (
                            <div key={group}>
                              <div className="bg-surface-card/40 px-3.5 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-soft">
                                {group}
                              </div>
                              <div className="divide-y divide-hairline-soft">
                                {groupItems.map(n => (
                                  <button
                                    key={n.id}
                                    type="button"
                                    onClick={() => toggleNotificationRead(n.id)}
                                    className="flex w-full items-start gap-2.5 px-3.5 py-2 text-left transition-colors hover:bg-floor-hover"
                                  >
                                    <span
                                      className={cn(
                                        'mt-1.5 size-1.5 shrink-0 rounded-full',
                                        n.unread ? 'bg-ink' : 'bg-transparent',
                                      )}
                                    />
                                    <div className="min-w-0 flex-1">
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="truncate text-[11.5px] font-medium text-ink">
                                          {n.title}
                                        </span>
                                        <span className="shrink-0 text-[10px] tabular-nums text-muted-soft">
                                          {n.time}
                                        </span>
                                      </div>
                                      <div className="truncate text-[10.5px] text-muted-soft">
                                        {n.detail}
                                      </div>
                                    </div>
                                  </button>
                                ))}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="divide-y divide-hairline-soft">
                        {visibleNotifications.map(n => (
                          <button
                            key={n.id}
                            type="button"
                            onClick={() => toggleNotificationRead(n.id)}
                            className="flex w-full items-start gap-2.5 px-3.5 py-2.5 text-left transition-colors hover:bg-floor-hover"
                          >
                            <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full border border-hairline-soft bg-surface-card text-[10px] font-semibold text-ink">
                              {n.actor}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center justify-between gap-2">
                                <span
                                  className={cn(
                                    'truncate text-[11.5px]',
                                    n.unread
                                      ? 'font-semibold text-ink'
                                      : 'font-medium text-muted-ink',
                                  )}
                                >
                                  {n.title}
                                </span>
                                <span className="shrink-0 text-[10px] tabular-nums text-muted-soft">
                                  {n.time}
                                </span>
                              </div>
                              <div className="truncate text-[10.5px] text-muted-soft">
                                {n.detail}
                              </div>
                            </div>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}
        </div>
      );

    case 'browser':
      return (
        <div className="flex h-full w-full flex-col gap-4 p-5 sm:p-6">
          <div className="flex shrink-0 items-center justify-center">
            <StageToggle
              size="md"
              value={workspaceTab}
              onChange={v =>
                setWorkspaceTab(v as 'browser' | 'terminal' | 'review')
              }
              options={[
                {value: 'browser', label: 'Browser', icon: GlobeIcon},
                {value: 'terminal', label: 'Terminal', icon: TerminalIcon},
                {
                  value: 'review',
                  label: 'Code review',
                  icon: GitPullRequestIcon,
                },
              ]}
            />
          </div>

          {workspaceTab === 'browser' ? (
            <div className="flex flex-1 flex-col justify-center gap-3 px-2 animate-in fade-in duration-150">
              <div className="overflow-hidden rounded-[14px] border border-hairline bg-surface shadow-sm">
                <div className="flex items-center gap-2 border-b border-hairline-soft bg-surface-card px-3 py-2">
                  <div className="flex items-center gap-1 text-muted-soft">
                    <ArrowLeftIcon className="size-3" />
                    <ArrowRightIcon className="size-3 opacity-40" />
                    <RotateCwIcon className="ml-0.5 size-3" />
                  </div>
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 rounded-md border border-hairline-soft bg-surface px-2.5 py-1 text-[11px] text-muted-ink">
                    <LockIcon className="size-2.5 shrink-0 text-muted-soft" />
                    <span className="truncate">
                      billing.acme-cloud.io/invoices?quarter=Q4
                    </span>
                  </div>
                  <span className="shrink-0 rounded-full border border-hairline-soft bg-surface px-2 py-0.5 text-[10px] font-medium text-ink">
                    Signed in
                  </span>
                </div>

                <div className="space-y-2.5 p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="text-[12.5px] font-semibold text-ink">
                        Q4 Vendor Invoices
                      </div>
                      <div className="text-[11px] text-muted-soft">
                        {browserMode === 'agent'
                          ? 'Boxy filtered unpaid invoices and selected the one due Friday'
                          : 'You are in control. Click any invoice row to inspect it.'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setBrowserMode(m =>
                          m === 'agent' ? 'takeover' : 'agent',
                        )
                      }
                      className={cn(
                        'inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors',
                        browserMode === 'takeover'
                          ? 'border-ink bg-ink text-canvas'
                          : 'border-hairline-soft bg-surface-card text-ink hover:border-hairline-strong',
                      )}
                    >
                      <HandIcon className="size-3" />
                      {browserMode === 'agent'
                        ? 'Take over'
                        : 'Hand back to Boxy'}
                    </button>
                  </div>

                  <div className="divide-y divide-hairline-soft overflow-hidden rounded-lg border border-hairline-soft">
                    {[
                      {
                        id: 'INV-4092',
                        vendor: 'CloudScale Hosting',
                        due: 'Due Fri',
                        amount: '$4,280',
                      },
                      {
                        id: 'INV-4089',
                        vendor: 'Figma Organization',
                        due: 'Paid',
                        amount: '$1,440',
                      },
                      {
                        id: 'INV-4084',
                        vendor: 'Linear Workspace',
                        due: 'Paid',
                        amount: '$960',
                      },
                    ].map(inv => {
                      const active = selectedInvoice === inv.id;

                      return (
                        <button
                          key={inv.id}
                          type="button"
                          onClick={() => setSelectedInvoice(inv.id)}
                          className={cn(
                            'flex w-full items-center gap-2.5 px-3 py-2 text-left text-[11.5px] transition-colors',
                            active
                              ? 'bg-selected text-ink'
                              : 'bg-surface text-muted-ink hover:bg-floor-hover',
                          )}
                        >
                          <span className="font-mono text-[11px] text-muted-soft">
                            {inv.id}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-medium text-ink">
                            {inv.vendor}
                          </span>
                          <span className="text-[10.5px] text-muted-soft">
                            {inv.due}
                          </span>
                          <span className="font-medium tabular-nums text-ink">
                            {inv.amount}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 rounded-[10px] border border-hairline-soft bg-surface px-3.5 py-2 text-[12px]">
                <CheckCircle2Icon className="size-3.5 shrink-0 text-success-ink" />
                <span className="min-w-0 flex-1 truncate text-ink">
                  {browserMode === 'agent'
                    ? `Extracted ${selectedInvoice} and matched it with your Q4 budget sheet`
                    : 'Paused while you interact with the page'}
                </span>
                <span className="shrink-0 text-[11px] text-muted-soft">
                  Open chat
                </span>
              </div>
            </div>
          ) : workspaceTab === 'terminal' ? (
            <div className="flex flex-1 flex-col justify-center gap-3 px-2 animate-in fade-in duration-150">
              <div className="overflow-hidden rounded-[14px] border border-hairline bg-surface shadow-sm">
                <div className="flex items-center justify-between gap-2 border-b border-hairline-soft bg-surface-card px-3.5 py-2">
                  <div className="flex items-center gap-1.5">
                    {(
                      [
                        {id: 'tests', label: 'tests'},
                        {id: 'server', label: 'dev server'},
                      ] as const
                    ).map(tab => (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setTerminalTab(tab.id)}
                        className={cn(
                          'inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-mono text-[11px] transition-colors',
                          terminalTab === tab.id
                            ? 'bg-selected font-medium text-ink'
                            : 'text-muted-soft hover:text-ink',
                        )}
                      >
                        <TerminalIcon className="size-3" />
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  <span className="font-mono text-[10.5px] text-muted-soft">
                    ~/checkout-app · fix/retry-key
                  </span>
                </div>

                {terminalTab === 'tests' ? (
                  <div className="space-y-1.5 bg-canvas px-4 py-3.5 font-mono text-[11.5px] leading-relaxed">
                    <div className="text-muted-ink">
                      <span className="text-muted-soft">$</span> pnpm test
                      checkout
                    </div>
                    <div className="pt-1 text-success-ink">
                      ✓ reuses idempotency key across retries{' '}
                      <span className="text-muted-soft">(18ms)</span>
                    </div>
                    <div className="text-success-ink">
                      ✓ stops after 3 failed 5xx attempts{' '}
                      <span className="text-muted-soft">(12ms)</span>
                    </div>
                    <div className="text-success-ink">
                      ✓ logs retry attempt metadata{' '}
                      <span className="text-muted-soft">(9ms)</span>
                    </div>
                    <div className="pt-1.5 text-ink">
                      Test Files{' '}
                      <span className="text-success-ink">2 passed</span> · Tests{' '}
                      <span className="text-success-ink">14 passed</span>{' '}
                      <span className="text-muted-soft">(0.8s)</span>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1.5 bg-canvas px-4 py-3.5 font-mono text-[11.5px] leading-relaxed">
                    <div className="text-muted-ink">
                      <span className="text-muted-soft">$</span> pnpm dev
                    </div>
                    <div className="pt-1 text-ink">
                      VITE v6.2.0{' '}
                      <span className="text-muted-soft">ready in 210 ms</span>
                    </div>
                    <div className="text-muted-ink">
                      ➜ Local:{' '}
                      <span className="text-ink">http://localhost:5173/</span>
                    </div>
                    <div className="pt-1 text-muted-soft">
                      [hmr] updated src/checkout-client.ts
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 rounded-[10px] border border-hairline-soft bg-surface px-3.5 py-2 text-[12px]">
                <CheckCircle2Icon className="size-3.5 shrink-0 text-success-ink" />
                <span className="min-w-0 flex-1 truncate text-ink">
                  Run servers, tests, and shell commands right next to your
                  thread
                </span>
              </div>
            </div>
          ) : (
            <div className="flex flex-1 flex-col justify-center gap-3 px-2 animate-in fade-in duration-150">
              <div className="overflow-hidden rounded-[14px] border border-hairline bg-surface-card">
                <div className="flex items-center justify-between gap-2 border-b border-hairline-soft px-3.5 py-2.5">
                  <div className="flex items-center gap-2 font-mono text-[11.5px] font-medium text-ink">
                    <FileCode2Icon className="size-3.5 text-muted-ink" />
                    <span>checkout-client.ts</span>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px]">
                    <span className="text-success-ink">+24</span>
                    <span className="text-muted-soft">-9</span>
                  </div>
                </div>

                <div className="divide-y divide-hairline-soft bg-canvas font-mono text-[11px]">
                  <div className="flex items-center gap-3 px-3.5 py-1.5 text-muted-soft">
                    <span className="w-4 shrink-0 text-right text-[10px] opacity-60">
                      41
                    </span>
                    <span className="truncate">
                      - const key = createIdempotencyKey();
                    </span>
                  </div>
                  <div className="flex items-center gap-3 bg-selected px-3.5 py-1.5 text-ink">
                    <span className="w-4 shrink-0 text-right text-[10px] opacity-70">
                      42
                    </span>
                    <span className="min-w-0 flex-1 truncate">
                      + const key = cart.retryKey ??
                      createIdempotencyKey(cart.id);
                    </span>
                    <span className="shrink-0 rounded-full border border-hairline bg-surface-card px-1.5 py-0.5 font-sans text-[10px] font-medium text-ink">
                      #1
                    </span>
                  </div>
                  <div className="flex items-center gap-3 px-3.5 py-1.5 text-muted-soft">
                    <span className="w-4 shrink-0 text-right text-[10px] opacity-60">
                      43
                    </span>
                    <span className="truncate">
                      &nbsp; return stripe.charges.create(&#123;cart,
                      key&#125;);
                    </span>
                  </div>
                </div>

                <div className="border-t border-hairline-soft bg-surface p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-1.5 text-[11px] font-medium text-ink">
                        <MessageCircleIcon className="size-3 text-muted-ink" />
                        <span>Pinned annotation on line 42</span>
                      </div>
                      <p className="text-[12px] leading-snug text-muted-ink">
                        “Also log the retry attempt count so we can track it in
                        Datadog.”
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAnnotationSent(s => !s)}
                      className={cn(
                        'shrink-0 rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors',
                        annotationSent
                          ? 'border border-hairline-soft bg-surface-card text-success-ink'
                          : 'bg-ink text-canvas hover:opacity-90',
                      )}
                    >
                      {annotationSent ? 'Sent to thread' : 'Ask Boxy to fix'}
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 rounded-[10px] border border-hairline-soft bg-surface px-3.5 py-2 text-[11.5px] text-muted-ink">
                <MessageSquareIcon className="size-3.5 shrink-0 text-muted-soft" />
                <span>
                  Pin annotations on code diffs, prototypes, or pages to point
                  Boxy to exact changes.
                </span>
              </div>
            </div>
          )}
        </div>
      );

    case 'memory':
      return (
        <div className="flex h-full w-full flex-col justify-center gap-3 p-5 sm:p-6">
          <div className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
            <div className="flex items-center gap-2 px-4 pt-2.5 pb-2 text-[12px] font-medium text-ink">
              <BrainIcon className="size-3.5 text-muted-ink" />
              <span>
                {memoryState === 'saved'
                  ? 'Remembered'
                  : memoryState === 'dismissed'
                    ? 'Dismissed'
                    : 'Remember this?'}
              </span>
              <span className="text-[11px] font-normal text-muted-ink">
                · Your memory
              </span>
            </div>
            <div className="mx-2 flex flex-col gap-1 rounded-[12px] border border-hairline-soft bg-surface px-3 py-2.5">
              <p className="text-[12px] font-medium text-ink">
                Open executive updates with the outcome first, then keep bullets
                under four lines.
              </p>
              <p className="text-[11px] text-muted-ink">
                Applied across every workspace and bot automatically.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2 px-4 py-2">
              {memoryState !== 'pending' ? (
                <button
                  type="button"
                  onClick={() => setMemoryState('pending')}
                  className="inline-flex items-center gap-1 text-[11px] text-muted-ink hover:text-ink"
                >
                  {memoryState === 'saved' ? (
                    <>
                      <CheckIcon className="size-3" /> Saved to your memory ·
                      Undo
                    </>
                  ) : (
                    'Dismissed · Undo'
                  )}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setMemoryState('dismissed')}
                    className="rounded-md px-2.5 py-1 text-[11px] text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    onClick={() => setMemoryState('saved')}
                    className="rounded-md bg-ink px-2.5 py-1 text-[11px] font-medium text-canvas transition-opacity hover:opacity-90"
                  >
                    Remember
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {[
              'Weekly sync notes live in Notion → Team Hub',
              'Avoid scheduling calls before 10:30 AM',
            ].map(fact => (
              <div
                key={fact}
                className="flex items-start gap-2 rounded-xl border border-hairline-soft bg-surface px-3 py-2 text-[11px] text-muted-ink"
              >
                <CheckIcon className="mt-0.5 size-3 shrink-0 text-muted-soft" />
                <span>{fact}</span>
              </div>
            ))}
          </div>
        </div>
      );

    case 'mods': {
      const checklistItems = [
        {id: 'tests', label: 'CI checks green on main'},
        {id: 'migrations', label: 'Database migrations reviewed'},
        {id: 'notes', label: 'Post release summary to #shipping'},
      ];

      const completedChecks = checklistItems.filter(
        item => deployChecks[item.id],
      ).length;

      return (
        <div className="flex h-full w-full flex-col justify-center gap-2.5 p-4 sm:p-5">
          <div className="ml-auto max-w-[90%] rounded-2xl border border-hairline-soft bg-surface px-3.5 py-2 text-[12px] leading-snug text-ink">
            Add a mod with a live CI status pill and a deploy checklist panel in
            the sidebar
          </div>

          <div className="overflow-hidden rounded-[16px] border border-hairline bg-surface-card">
            <div className="flex items-center justify-between gap-2.5 border-b border-hairline-soft px-3.5 py-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-hairline-soft bg-surface text-ink">
                  <BlocksIcon className="size-3.5" />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-[12.5px] font-medium text-ink">
                    Deploy Companion
                  </div>
                  <div className="text-[11px] text-muted-soft">
                    Custom mod · 2 UI slots
                  </div>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <span className="text-[11px] text-muted-soft">
                  {modEnabled ? 'On' : 'Paused'}
                </span>
                <Switch
                  checked={modEnabled}
                  onCheckedChange={setModEnabled}
                  aria-label="Toggle Deploy Companion mod"
                />
              </div>
            </div>

            <div
              className={cn(
                'space-y-2.5 p-3 transition-opacity duration-150',
                !modEnabled && 'pointer-events-none opacity-45',
              )}
            >
              <div className="flex items-center justify-between gap-2 rounded-lg border border-hairline-soft bg-surface px-3 py-1.5 text-[11px]">
                <span className="text-muted-soft">Status bar pill</span>
                <span className="inline-flex items-center gap-1.5 rounded-full border border-hairline-soft bg-surface-card px-2 py-0.5 font-medium text-ink">
                  <span className="size-1.5 rounded-full bg-success-ink" />
                  CI passing · 14/14
                </span>
              </div>

              <div className="overflow-hidden rounded-lg border border-hairline-soft bg-surface">
                <div className="flex items-center justify-between border-b border-hairline-soft px-3 py-1.5 text-[11px]">
                  <span className="font-medium text-ink">
                    Sidebar · Deploy checklist
                  </span>
                  <span className="tabular-nums text-muted-soft">
                    {completedChecks === checklistItems.length
                      ? 'Ready to ship'
                      : `${completedChecks}/${checklistItems.length} done`}
                  </span>
                </div>
                <div className="divide-y divide-hairline-soft">
                  {checklistItems.map(item => {
                    const checked = Boolean(deployChecks[item.id]);

                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() =>
                          setDeployChecks(prev => ({
                            ...prev,
                            [item.id]: !prev[item.id],
                          }))
                        }
                        className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left text-[11.5px] transition-colors hover:bg-floor-hover"
                      >
                        <span
                          className={cn(
                            'flex size-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors',
                            checked
                              ? 'border-ink bg-ink text-canvas'
                              : 'border-hairline-strong bg-surface-card text-transparent',
                          )}
                        >
                          <CheckIcon className="size-2.5" />
                        </span>
                        <span
                          className={cn(
                            'min-w-0 flex-1 truncate',
                            checked
                              ? 'text-muted-soft line-through'
                              : 'text-ink',
                          )}
                        >
                          {item.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-soft">
            <span>Also build:</span>
            {[
              {label: 'Telegram remote', icon: MessageCircleIcon},
              {label: 'PR review queue', icon: GitPullRequestIcon},
              {label: 'Focus timer', icon: TimerIcon},
              {label: 'Task-done chime', icon: Volume2Icon},
            ].map(({label, icon: IdeaIcon}) => (
              <span
                key={label}
                className="inline-flex items-center gap-1 rounded-full border border-hairline-soft bg-surface px-2 py-0.5 text-muted-ink"
              >
                <IdeaIcon className="size-2.5 shrink-0 text-muted-soft" />
                {label}
              </span>
            ))}
          </div>
        </div>
      );
    }
  }
}
