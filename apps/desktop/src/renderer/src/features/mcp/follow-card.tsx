import {
  followSubject,
  type McpProposalRequest,
  type PendingAction,
} from '@n8n-werk/protocol';
import {
  Bell,
  BellOff,
  CircleCheck,
  LockKeyhole,
  MessageCircleQuestion,
  Reply,
  type LucideIcon,
} from 'lucide-react';
import {type ReactNode, useState} from 'react';

import {CodePre} from '@/components/code-block';
import {
  CheckIcon,
  ChevronRightIcon,
  SpinnerIcon,
  XIcon,
} from '@/components/icons';
import {ProposalNote} from '@/components/proposal-card';
import {Button} from '@/components/ui/button';
import {CARD_TARGET, cardAnswerTarget} from '@/features/vim/nav-targets';
import {VimKeyHint} from '@/features/vim/vim-key-hint';
import {focusArrived} from '@/lib/focus';

import {McpLogo} from './mcp-icons';

type FollowRequest = Extract<
  McpProposalRequest,
  {type: 'mcp.follow' | 'mcp.unfollow'}
>;
type McpAction = Extract<PendingAction, {kind: 'mcp'}>;
type Answer = (approved: boolean) => Promise<void>;

function Decision({
  icon: Icon,
  title,
  server,
  children,
  note,
  details,
  disclosure,
  cancel,
  confirm,
  onAnswer,
}: {
  icon: LucideIcon;
  title: string;
  server: string;
  children: ReactNode;
  note: string;
  details: ReactNode;
  disclosure: string;
  cancel: string;
  confirm: string;
  onAnswer: Answer;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'confirm' | 'cancel' | null>(null);

  const answer = (approved: boolean) => {
    setBusy(approved ? 'confirm' : 'cancel');
    void onAnswer(approved).catch(() => setBusy(null));
  };

  return (
    <section
      {...CARD_TARGET}
      className="w-[512px] max-w-full overflow-hidden rounded-[16px] border border-hairline bg-surface-card wrap-anywhere text-ink"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-4 pt-3 pb-2.5">
        <Icon size={15} strokeWidth={1.8} className="shrink-0 text-muted-ink" />
        <h2 className="min-w-0 type-body font-medium">{title}</h2>
        <span className="ml-auto flex items-center gap-1.5 type-caption text-muted-ink">
          <McpLogo server={server} />
          {server}
        </span>
      </div>
      <div className="mx-2 flex flex-col gap-2.5 rounded-[12px] border border-hairline-soft bg-surface px-3.5 py-3 type-small">
        {children}
      </div>
      <div className="flex items-start gap-2 px-4 pt-3 type-caption text-muted-ink">
        <LockKeyhole size={13} className="mt-0.5 shrink-0" />
        <span>{note}</span>
      </div>
      {open && (
        <div className="mx-3 mt-3 flex flex-col gap-2 type-caption text-muted-ink">
          {details}
        </div>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 py-2.5 pr-2.5 pl-3.5">
        <button
          type="button"
          className="flex cursor-pointer items-center gap-1 type-caption text-muted-ink hover:text-ink"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <ChevronRightIcon size={12} className={open ? 'rotate-90' : ''} />
          {disclosure}
        </button>
        <div className="ml-auto flex flex-wrap justify-end gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy !== null}
            {...cardAnswerTarget('reject')}
            onClick={() => answer(false)}
          >
            {busy === 'cancel' && <SpinnerIcon size={13} />}
            {cancel}
            <VimKeyHint command="card.reject" />
          </Button>
          <Button
            size="sm"
            disabled={busy !== null}
            {...cardAnswerTarget('allow')}
            onClick={() => answer(true)}
            ref={focusArrived}
          >
            {busy === 'confirm' && <SpinnerIcon size={13} />}
            {confirm}
            <VimKeyHint command="card.allow" />
          </Button>
        </div>
      </div>
    </section>
  );
}

const groups = [
  {
    category: 'attention',
    title: 'Needs your attention',
    icon: MessageCircleQuestion,
  },
  {category: 'outcome', title: 'When it finishes', icon: CircleCheck},
  {category: undefined, title: 'Updates in this thread', icon: Bell},
] as const;

export function FollowCard({
  request,
  onAnswer,
}: {
  request: FollowRequest;
  onAnswer: Answer;
}): ReactNode {
  const stop = request.type === 'mcp.unfollow';
  const {name, event, notices} = request;
  const reads = [
    ...new Set(notices?.flatMap(n => (n.snapshot ? [n.snapshot.tool] : []))),
  ];

  const count = reads.length;
  let note = count
    ? 'Boxy checks for updates when reconnecting. It never replies for you.'
    : 'Push and available replay only. Boxy never replies for you.';

  if (notices?.some(n => n.snapshot?.onMissingDetail))
    note =
      'Boxy checks for updates on reconnect and looks up missing details when alerts arrive. It never replies for you.';

  return (
    <Decision
      icon={stop ? BellOff : Bell}
      title={`${stop ? 'Stop following' : 'Follow'} ${followSubject(request)}?`}
      server={name}
      note={stop ? 'Previous updates stay in this thread.' : note}
      disclosure={
        !stop && count
          ? `${count} read-only ${count === 1 ? 'tool' : 'tools'}`
          : 'Request details'
      }
      details={
        <>
          <div>
            Event: <code className="text-ink">{event}</code> ·{' '}
            <code>{JSON.stringify(request.arguments)}</code>
          </div>
          {!stop && reads.map(tool => <code key={tool}>{tool}</code>)}
          {!stop && notices && (
            <details>
              <summary className="cursor-pointer hover:text-ink">
                All filters and permissions
              </summary>
              <CodePre className="mt-2 max-h-48 text-[11px]">
                {JSON.stringify(notices, null, 2)}
              </CodePre>
            </details>
          )}
        </>
      }
      cancel="Cancel"
      confirm={stop ? 'Stop following' : 'Follow in this thread'}
      onAnswer={onAnswer}
    >
      {!stop && request.subjectUrl && (
        <div className="type-caption text-muted-ink">
          Source: {request.subjectUrl}
        </div>
      )}
      {stop && 'New updates and automatic lookups for this follow will stop.'}
      {!stop &&
        (!notices || !notices.length) &&
        'New events will appear here when the thread is idle.'}
      {!stop &&
        notices &&
        notices.length > 0 &&
        groups.map(({category, title, icon: Icon}) => {
          const labels = notices
            .filter(n => n.category === category)
            .map(n => (n.link ? `${n.label} (${n.link.label})` : n.label));

          if (!labels.length) return null;

          return (
            <div key={title} className="flex items-start gap-2.5">
              <Icon size={15} className="mt-0.5 shrink-0 text-muted-ink" />
              <div className="min-w-0">
                <div className="font-medium">{title}</div>
                <div className="text-muted-ink">{labels.join(' · ')}</div>
              </div>
            </div>
          );
        })}
    </Decision>
  );
}

export function FollowReplyCard({
  action,
  status,
  expired,
  onAnswer,
}: {
  action: McpAction;
  status: 'pending' | 'approved' | 'rejected';
  expired?: boolean;
  onAnswer: Answer;
}): ReactNode {
  const context = action.followReply;
  if (!context) return null;
  const approved = status === 'approved';
  if (status !== 'pending')
    return (
      <ProposalNote
        icon={approved ? <CheckIcon size={12} /> : <XIcon size={12} />}
      >
        {approved
          ? 'Reply approved'
          : expired
            ? 'Reply approval expired'
            : 'Reply not sent'}{' '}
        · {context.subject} · {context.item}
      </ProposalNote>
    );
  const inputObj =
    action.input && typeof action.input === 'object'
      ? (action.input as Record<string, unknown>)
      : undefined;

  const reply = inputObj?.[context.textField];
  const replyText = reply === undefined || reply === null ? '' : String(reply);
  const note = ['This sends one reply.', context.effect, action.reason]
    .filter(Boolean)
    .join(' ');

  return (
    <Decision
      icon={Reply}
      title="Send this reply?"
      server={action.server}
      note={note}
      disclosure="Request details"
      details={
        <>
          <code>
            {action.tool} · {action.server}
          </code>
          <CodePre className="max-h-60 overflow-y-auto text-[12px]">
            {JSON.stringify(action.input, null, 2)}
          </CodePre>
        </>
      }
      cancel="Don’t send"
      confirm="Send reply"
      onAnswer={onAnswer}
    >
      <div>
        <div className="type-caption text-muted-ink">
          {context.subject} · {context.item}
        </div>
        <div className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap">
          {context.prompt}
        </div>
      </div>
      <div className="border-t border-hairline-soft pt-2.5">
        <div className="type-caption text-muted-ink">Your reply</div>
        <div className="mt-1 max-h-48 overflow-y-auto font-medium whitespace-pre-wrap">
          {replyText}
        </div>
      </div>
    </Decision>
  );
}
