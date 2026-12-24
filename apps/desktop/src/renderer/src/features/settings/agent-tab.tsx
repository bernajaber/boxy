import {
  type ApprovalPolicy,
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  DEFAULT_BOT_TEAM_MAX_DEPTH,
  MAX_BOT_TEAM_MAX_DEPTH,
  MIN_BOT_TEAM_MAX_DEPTH,
  describeRule,
  type MessageWhileRunning,
  NETWORK_ACCESS,
  type NetworkAccess,
  type PermissionRule,
  type SubagentAccess,
} from '@n8n-werk/protocol';
import type {SettingsUpdate} from '@n8n-werk/protocol/host-api/inputs';
import type {KeepAwakeMode} from '@n8n-werk/protocol/host-api/ipc';
import type {AppSettings} from '@n8n-werk/protocol/host-api/types';
import {
  CornerDownRightIcon,
  GitBranchIcon,
  GitForkIcon,
  ListEndIcon,
  OctagonXIcon,
} from 'lucide-react';
import {useEffect, useState} from 'react';

import {XIcon} from '@/components/icons';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {SettingsSelect} from '@/components/settings-select';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';
import {Switch} from '@/components/ui/switch';
import {host, local as localApi} from '@/lib/host';
import {KEEP_AWAKE_MODES, setKeepAwake, useKeepAwake} from '@/lib/keep-awake';

import {NETWORK_OPTIONS, POLICIES} from './policies';
import {useProjects} from './use-projects';

const START_IN = [
  {
    value: 'checkout',
    label: 'The main checkout',
    description: 'On whatever branch it has out, usually the default one.',
    icon: <GitBranchIcon size={12} />,
  },
  {
    value: 'worktree',
    label: 'A new worktree',
    description:
      'Its own worktree from the default branch, named from what you ask.',
    icon: <GitForkIcon size={12} />,
  },
];

const MESSAGE_MODES: {
  value: MessageWhileRunning;
  label: string;
  detail: string;
  icon: typeof ListEndIcon;
}[] = [
  {
    value: 'steer',
    icon: CornerDownRightIcon,
    label: 'Steer',
    detail:
      'The message joins the running turn, and the agent sees it at its next step.',
  },
  {
    value: 'queue',
    icon: ListEndIcon,
    label: 'Queue',
    detail: 'The message waits and is sent when the running turn finishes.',
  },
  {
    value: 'interrupt',
    icon: OctagonXIcon,
    label: 'Interrupt',
    detail: 'The running turn is stopped and the message is sent right away.',
  },
];

const SUBAGENT_ACCESS: {
  value: SubagentAccess;
  label: string;
  detail: string;
}[] = [
  {
    value: 'thread',
    label: 'Same as thread',
    detail:
      "Subagents can edit files, run commands and use connected services, under the thread's approval policy. They ask where the thread would.",
  },
  {
    value: 'read-only',
    label: 'Read only',
    detail:
      'Subagents only look things up in your files and connected services, and never change anything.',
  },
];

/** Days archived threads are kept before deletion; 3 is the default, 0 keeps them forever. */
const ARCHIVE_DAYS = [3, 7, 14, 30];

const archiveLabel = (days: number) => {
  if (days <= 0) return 'Never';

  return days === 1 ? '1 day' : `${days} days`;
};

const archiveOptions = (current: number) => {
  const positive = [
    ...new Set([...ARCHIVE_DAYS, ...(current > 0 ? [current] : [])]),
  ].sort((a, b) => a - b);

  return [
    ...positive.map(n => ({
      value: String(n),
      label:
        n === DEFAULT_ARCHIVE_RETENTION_DAYS
          ? `${archiveLabel(n)} (default)`
          : archiveLabel(n),
    })),
    {value: '0', label: 'Never'},
  ];
};

/** Model calls per turn to choose from; 200 is the default. */
const MAX_STEPS = [50, 100, 200, 500, 1000, 1500, 2000];

const stepOptions = (current: number) =>
  [...new Set([...MAX_STEPS, current])]
    .sort((a, b) => a - b)
    .map(n => ({
      value: String(n),
      label: n === 200 ? `${n} (default)` : String(n),
    }));

/** Images per request to choose from; 50 is the default. */
const MAX_IMAGES = [10, 20, 50, 100, 200];
const DEFAULT_MAX_IMAGES = 50;

const imageOptions = (current: number) =>
  [...new Set([...MAX_IMAGES, current])]
    .sort((a, b) => a - b)
    .map(n => ({
      value: String(n),
      label: n === DEFAULT_MAX_IMAGES ? `${n} (default)` : String(n),
    }));

/** Minutes a subagent run may take to choose from; 10 is the default. */
const SUBAGENT_MINUTES = [5, 10, 20, 30, 60, 120, 240];

const minutes = (n: number) =>
  n % 60 === 0 ? `${n / 60} hour${n === 60 ? '' : 's'}` : `${n} min`;

const minuteOptions = (current: number) =>
  [...new Set([...SUBAGENT_MINUTES, current])]
    .sort((a, b) => a - b)
    .map(n => ({
      value: String(n),
      label: n === 10 ? `${minutes(n)} (default)` : minutes(n),
    }));

/** Subagents one thread runs at once to choose from; 4 is the default. */
const CONCURRENT = [2, 4, 8, 16, 32, 64];

const concurrentOptions = (current: number) =>
  [...new Set([...CONCURRENT, current])]
    .sort((a, b) => a - b)
    .map(n => ({
      value: String(n),
      label: n === 4 ? `${n} (default)` : String(n),
    }));

const botTeamDepthOptions = Array.from(
  {length: MAX_BOT_TEAM_MAX_DEPTH - MIN_BOT_TEAM_MAX_DEPTH + 1},
  (_, i) => {
    const depth = MIN_BOT_TEAM_MAX_DEPTH + i;

    return {
      value: String(depth),
      label:
        depth === DEFAULT_BOT_TEAM_MAX_DEPTH
          ? `${depth} (default)`
          : String(depth),
    };
  },
);

const removeRule = (rule: PermissionRule) =>
  host.settings({type: 'settings.removeRule', rule});

/** macOS Full Disk Access status, re-checked when the window regains focus; null off macOS or on a remote host. */
function useFullDiskAccess(): {
  granted: boolean | null;
  openSettings: () => void;
} | null {
  const local = localApi();
  const isMacDesktop = host.platform === 'darwin' && Boolean(local);
  const [granted, setGranted] = useState<boolean | null>(null);

  useEffect(() => {
    if (!isMacDesktop || !local) return;

    let active = true;

    const refresh = () => {
      void local.fullDiskAccessStatus().then(value => {
        if (active) setGranted(value);
      });
    };

    refresh();
    window.addEventListener('focus', refresh);

    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [isMacDesktop, local]);

  if (!isMacDesktop || !local) return null;

  return {
    granted,
    openSettings: () => void local.openFullDiskAccessSettings(),
  };
}

export type Save = (update: SettingsUpdate) => Promise<void>;

export function AgentTab({
  settings,
  blurb,
  onSave,
}: {
  settings: AppSettings;
  blurb: string;
  onSave: Save;
}) {
  const current = POLICIES.find(p => p.value === settings.policy);
  const subagents = SUBAGENT_ACCESS.find(
    a => a.value === settings.subagentAccess,
  );

  // "Same as thread" shows the policy it follows now.
  const ReadOnlyIcon = POLICIES[0]!.icon;
  const ThreadIcon = current?.icon ?? ReadOnlyIcon;
  const projects = useProjects();
  const fullDiskAccess = useFullDiskAccess();
  const keepAwake = useKeepAwake();

  const outcome = (rule: PermissionRule) => {
    const verdict =
      rule.decision === 'allow' ? 'Always allowed' : 'Always denied';

    if (rule.match.kind !== 'external' || !rule.match.project) return verdict;
    const id = rule.match.project;

    return `${verdict} in ${projects.find(p => p.id === id)?.name ?? 'a removed workspace'}`;
  };

  return (
    <>
      <SettingsHeader title="Agent" description={blurb} />

      <SettingsSection
        title="Permissions"
        hint="What new threads start with, in every workspace. A thread keeps its own, changed in its composer."
      >
        <SettingsCard>
          <SettingsRow
            title="Approval policy"
            description={
              current?.detail ?? 'Decide how much Boxy can do without asking.'
            }
          >
            <SettingsSelect
              title="Approval policy"
              label={current?.label ?? settings.policy}
              value={settings.policy}
              aria-label="Approval policy"
              onValueChange={value =>
                void onSave({policy: value as ApprovalPolicy})
              }
              options={POLICIES.map(p => ({
                value: p.value,
                label: p.label,
                description: p.detail,
                danger: p.value === 'yolo',
                icon: <p.icon size={12} />,
              }))}
            />
          </SettingsRow>
          <SettingsRow
            title="Sandbox commands"
            description={
              host.platform === 'linux' && localApi()
                ? 'Requires Bubblewrap and user namespaces. Commands use workspace and approved folders, with private home and temp folders. Full access bypasses isolation.'
                : 'Limit local shell commands to the workspace and temp folders with the OS sandbox. Full access threads always run unsandboxed.'
            }
          >
            <Switch
              checked={settings.sandbox}
              aria-label="Sandbox commands"
              onCheckedChange={on => void onSave({sandbox: on})}
            />
          </SettingsRow>
          <SettingsRow
            title="Network for commands"
            description={NETWORK_ACCESS[settings.network].detail}
          >
            <SettingsSelect
              title="Network for commands"
              label={NETWORK_ACCESS[settings.network].label}
              value={settings.network}
              aria-label="Network for commands"
              onValueChange={value =>
                void onSave({network: value as NetworkAccess})
              }
              options={NETWORK_OPTIONS.map(n => ({
                value: n.value,
                label: n.label,
                icon: <n.icon size={12} />,
              }))}
            />
          </SettingsRow>
          {fullDiskAccess && (
            <SettingsRow
              title="Full Disk Access"
              description="Stops macOS from repeatedly asking to access data from other apps when commands use tools like Docker."
            >
              {fullDiskAccess.granted ? (
                <Badge variant="success">Granted</Badge>
              ) : (
                <Button
                  variant="outline"
                  disabled={fullDiskAccess.granted === null}
                  onClick={fullDiskAccess.openSettings}
                >
                  Open System Settings
                </Button>
              )}
            </SettingsRow>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Worktrees and threads"
        hint="When the agent moves to its own branch or hands work to a new thread."
      >
        <SettingsCard>
          <SettingsRow
            title="Start new threads in"
            description="Where a new thread starts in a git workspace. You can still pick another place under the composer for one thread."
          >
            <SettingsSelect
              title="Start new threads in"
              label={
                START_IN.find(o => o.value === settings.startThreadsIn)?.label
              }
              value={settings.startThreadsIn}
              aria-label="Start new threads in"
              onValueChange={v =>
                void onSave({startThreadsIn: v as 'checkout' | 'worktree'})
              }
              options={START_IN}
            />
          </SettingsRow>
          <SettingsRow
            title="Auto-pull default branch"
            description="Automatically fast-forward the main checkout's default branch when it is clean and no threads are running in it."
          >
            <Switch
              checked={settings.autoPullDefaultBranch}
              aria-label="Auto-pull default branch"
              onCheckedChange={on => void onSave({autoPullDefaultBranch: on})}
            />
          </SettingsRow>
          <SettingsRow
            title="Create worktrees without asking"
            description="The agent moves its thread into a new or existing worktree without a card. Uncommitted changes stay in the original folder. Threads with Full access never ask."
          >
            <Switch
              checked={settings.autoWorktrees}
              aria-label="Create worktrees without asking"
              onCheckedChange={on => void onSave({autoWorktrees: on})}
            />
          </SettingsRow>
          <SettingsRow
            title="Start threads without asking"
            description="The agent starts new threads without a card, in the workspace and worktree it picked. A thread in a new worktree also needs worktrees to be allowed. Threads with Full access never ask."
          >
            <Switch
              checked={settings.autoThreads}
              aria-label="Start threads without asking"
              onCheckedChange={on => void onSave({autoThreads: on})}
            />
          </SettingsRow>
          <SettingsRow
            title="Push thread snapshots"
            description="After each turn, worktree threads save their files to refs/rokura/… in the repository. When on, those refs are also pushed to origin."
          >
            <Switch
              checked={settings.pushSnapshots}
              aria-label="Push thread snapshots"
              onCheckedChange={on => void onSave({pushSnapshots: on})}
            />
          </SettingsRow>
          <SettingsRow
            title="Copy into new worktrees"
            description="Files git ignores, like .env, that each new worktree gets a copy of, in every workspace. Separate patterns with commas; leave empty to copy nothing."
          >
            <PatternsInput
              key={settings.worktreeCopy.join(',')}
              patterns={settings.worktreeCopy}
              onSave={worktreeCopy => void onSave({worktreeCopy})}
            />
          </SettingsRow>
          <SettingsRow
            title="Archive window"
            description="Archived threads, along with their blobs and unused worktrees, are permanently deleted after this window. Bot threads are never deleted."
          >
            <SettingsSelect
              title="Archive window"
              label={archiveLabel(settings.archiveRetentionDays)}
              value={String(settings.archiveRetentionDays)}
              aria-label="Archive window"
              onValueChange={value =>
                void onSave({archiveRetentionDays: Number(value)})
              }
              options={archiveOptions(settings.archiveRetentionDays)}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Git"
        hint="How commits created from Boxy are attributed."
      >
        <SettingsCard>
          <SettingsRow
            title="Commit attribution"
            description="End git commit messages with Co-Authored-By and Assisted-By trailers for the model and subagents that wrote them."
          >
            <Switch
              checked={settings.commitAttribution}
              aria-label="Commit attribution"
              onCheckedChange={on => void onSave({commitAttribution: on})}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Turns"
        hint="How the agent handles each message you send."
      >
        <SettingsCard>
          <SettingsRow
            title="Message while the agent is working"
            description={
              MESSAGE_MODES.find(m => m.value === settings.messageWhileRunning)
                ?.detail
            }
          >
            <SettingsSelect
              title="Message while the agent is working"
              label={
                MESSAGE_MODES.find(
                  m => m.value === settings.messageWhileRunning,
                )?.label ?? settings.messageWhileRunning
              }
              value={settings.messageWhileRunning}
              aria-label="Message while the agent is working"
              onValueChange={value =>
                void onSave({messageWhileRunning: value as MessageWhileRunning})
              }
              options={MESSAGE_MODES.map(m => ({
                value: m.value,
                label: m.label,
                description: m.detail,
                icon: <m.icon size={12} />,
              }))}
            />
          </SettingsRow>
          <SettingsRow
            title="Suggested prompts"
            description="After the agent finishes, the empty box offers its guess at your next message. Press Tab to accept. Each suggestion counts as an extra request to the small model."
          >
            <Switch
              checked={settings.promptSuggestions}
              aria-label="Suggested prompts"
              onCheckedChange={on => void onSave({promptSuggestions: on})}
            />
          </SettingsRow>
          <SettingsRow
            title="Steps per turn"
            description="The most model calls the agent makes for one message before it stops and reports back. Applies from each thread's next message."
          >
            <SettingsSelect
              title="Steps per turn"
              label={String(settings.maxSteps)}
              value={String(settings.maxSteps)}
              aria-label="Steps per turn"
              onValueChange={value => void onSave({maxSteps: Number(value)})}
              options={stepOptions(settings.maxSteps)}
            />
          </SettingsRow>
          <SettingsRow
            title="Images per request"
            description="The most screenshots and images the model sees at once. Older ones are left out with a note saying where they came from, so the agent can look again. Anthropic models take at most 100."
          >
            <SettingsSelect
              title="Images per request"
              label={String(settings.maxImages)}
              value={String(settings.maxImages)}
              aria-label="Images per request"
              onValueChange={value => void onSave({maxImages: Number(value)})}
              options={imageOptions(settings.maxImages)}
            />
          </SettingsRow>
          {keepAwake && (
            <>
              <SettingsRow
                title="Keep this computer awake"
                description="Stops it going to sleep on its own, so agents keep working while you're away."
              >
                <SettingsSelect
                  title="Keep this computer awake"
                  label={
                    KEEP_AWAKE_MODES.find(m => m.value === keepAwake.mode)
                      ?.label
                  }
                  value={keepAwake.mode}
                  aria-label="Keep this computer awake"
                  onValueChange={value => setKeepAwake(value as KeepAwakeMode)}
                  options={KEEP_AWAKE_MODES.map(m => ({
                    value: m.value,
                    label: m.label,
                    description: m.description,
                    icon: <m.icon size={12} />,
                  }))}
                />
              </SettingsRow>
              <SettingsRow
                title="Keep screen on"
                description={
                  keepAwake.mode !== 'off' && keepAwake.keepDisplay
                    ? 'Also prevents the display from turning off and locking while awake.'
                    : 'Off by default so the screen still turns off and locks when unattended.'
                }
              >
                <Switch
                  checked={keepAwake.keepDisplay}
                  disabled={keepAwake.mode === 'off'}
                  onCheckedChange={keepDisplay => setKeepAwake({keepDisplay})}
                  aria-label="Keep screen on"
                />
              </SettingsRow>
            </>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Subagents"
        hint="Helpers the agent sends off to look things up or work in parallel."
      >
        <SettingsCard>
          <SettingsRow title="Access" description={subagents?.detail}>
            <SettingsSelect
              title="Subagents"
              label={subagents?.label ?? settings.subagentAccess}
              value={settings.subagentAccess}
              aria-label="Subagents"
              onValueChange={value =>
                void onSave({subagentAccess: value as SubagentAccess})
              }
              options={SUBAGENT_ACCESS.map(a => ({
                value: a.value,
                label: a.label,
                description: a.detail,
                icon:
                  a.value === 'thread' ? (
                    <ThreadIcon size={12} />
                  ) : (
                    <ReadOnlyIcon size={12} />
                  ),
              }))}
            />
          </SettingsRow>
          <SettingsRow
            title="Steps"
            description="The most model calls one subagent makes before it stops. Its progress is kept, and the agent can resume it."
          >
            <SettingsSelect
              title="Subagent steps"
              label={String(settings.subagentMaxSteps)}
              value={String(settings.subagentMaxSteps)}
              aria-label="Subagent steps"
              onValueChange={value =>
                void onSave({subagentMaxSteps: Number(value)})
              }
              options={stepOptions(settings.subagentMaxSteps)}
            />
          </SettingsRow>
          <SettingsRow
            title="Time limit"
            description="How long one subagent works before it stops. Its progress is kept, and the agent can resume it."
          >
            <SettingsSelect
              title="Subagent time limit"
              label={minutes(settings.subagentTimeoutMinutes)}
              value={String(settings.subagentTimeoutMinutes)}
              aria-label="Subagent time limit"
              onValueChange={value =>
                void onSave({subagentTimeoutMinutes: Number(value)})
              }
              options={minuteOptions(settings.subagentTimeoutMinutes)}
            />
          </SettingsRow>
          <SettingsRow
            title="Running at once"
            description="How many subagents one thread runs at the same time. More wait for a free slot."
          >
            <SettingsSelect
              title="Subagents at once"
              label={String(settings.subagentMaxConcurrent)}
              value={String(settings.subagentMaxConcurrent)}
              aria-label="Subagents at once"
              onValueChange={value =>
                void onSave({subagentMaxConcurrent: Number(value)})
              }
              options={concurrentOptions(settings.subagentMaxConcurrent)}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="Bot teams">
        <SettingsCard>
          <SettingsRow
            title="Maximum team depth"
            description="Count top-level bots as level 1. Lowering the limit won’t change existing teams."
          >
            <SettingsSelect
              title="Maximum team depth"
              label={String(settings.botTeamMaxDepth)}
              value={String(settings.botTeamMaxDepth)}
              aria-label="Maximum team depth"
              onValueChange={value =>
                void onSave({botTeamMaxDepth: Number(value)})
              }
              options={botTeamDepthOptions}
            />
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection
        title="Saved answers"
        hint="Actions you chose “Don’t ask again” for. Deny wins over allow, and allow never lifts the read-only policy."
      >
        <SettingsCard>
          {settings.rules.length === 0 ? (
            <SettingsRow
              title="None yet"
              description="Choose “Always allow” on an approval to add one."
            />
          ) : (
            settings.rules.map(rule => (
              <SettingsRow
                key={JSON.stringify(rule)}
                title={describeRule(rule)}
                description={outcome(rule)}
              >
                <Button
                  variant="ghost"
                  size="sm"
                  aria-label="Remove rule"
                  onClick={() => void removeRule(rule)}
                >
                  <XIcon size={12} />
                </Button>
              </SettingsRow>
            ))
          )}
        </SettingsCard>
      </SettingsSection>
    </>
  );
}

/** Comma-separated patterns, saved when the field loses focus or on Enter, and only when they changed. */
function PatternsInput({
  patterns,
  onSave,
}: {
  patterns: string[];
  onSave: (patterns: string[]) => void;
}) {
  const [value, setValue] = useState(patterns.join(', '));

  const save = () => {
    const next = value
      .split(',')
      .map(p => p.trim())
      .filter(Boolean);

    if (next.join(',') !== patterns.join(',')) onSave(next);
  };

  return (
    <Input
      aria-label="Copy into new worktrees"
      className="h-8 w-64 font-mono text-xs max-md:w-full"
      value={value}
      placeholder="Nothing"
      spellCheck={false}
      onChange={e => setValue(e.target.value)}
      onBlur={save}
      onKeyDown={e => {
        if (e.key === 'Enter') save();
      }}
    />
  );
}
