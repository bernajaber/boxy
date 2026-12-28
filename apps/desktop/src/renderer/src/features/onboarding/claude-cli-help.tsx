import {ChevronRightIcon, TerminalIcon} from 'lucide-react';

import {CopyButton} from '@/components/copy-button';
import {local} from '@/lib/host';
import {PLATFORM, platformUi} from '@/lib/platform';
import {cn} from '@/lib/utils';

import type {ClaudeCliIssue, ClaudeCliProblem} from './claude-cli-problem';

interface Step {
  label: string;
  command: string;
}

const SIGN_IN: Step = {
  label: 'Sign in with your Claude account',
  command: 'claude auth login',
};

function copy(problem: ClaudeCliProblem): {
  title: string;
  description: string;
  steps: Step[];
} {
  switch (problem) {
    case 'missing': {
      const os =
        (typeof window !== 'undefined'
          ? window.n8nWerk?.platform
          : undefined) ?? PLATFORM;

      const ui = platformUi(os);

      return {
        title: 'Claude Code isn’t installed',
        description: local()
          ? 'Claude plan sign-in runs through Claude Code on this computer. Run these in a terminal, then try again.'
          : 'Claude plan sign-in runs through Claude Code where n8n Werk runs. Run these in a terminal on that machine, then try again.',
        steps: [
          {
            label:
              os === 'win32'
                ? 'Install Claude Code in PowerShell'
                : 'Install Claude Code',
            command: ui.claudeInstallCommand,
          },
          SIGN_IN,
        ],
      };
    }

    case 'outdated':
      return {
        title: 'Claude Code needs an update',
        description:
          'This version of Claude Code is too old for Boxy. Update it in a terminal, then try again.',
        steps: [{label: 'Update Claude Code', command: 'claude update'}],
      };
    case 'api-key':
      return {
        title: 'Claude Code is using an API key',
        description:
          'It’s signed in with an API key or a cloud provider, which bills per use instead of your Claude plan. Sign in with your Claude account, then try again.',
        steps: [SIGN_IN],
      };
    case 'signed-out':
      return {
        title: 'Claude Code isn’t signed in',
        description: local()
          ? 'Run this in a terminal to connect it to your Claude plan, then try again.'
          : 'Run this in a terminal where n8n Werk runs to connect it to your Claude plan, then try again.',
        steps: [SIGN_IN],
      };
    case 'login-timed-out':
      return {
        title: 'Sign-in timed out',
        description:
          'Boxy stopped waiting for the browser. Try again and finish signing in there, or sign in from a terminal.',
        steps: [SIGN_IN],
      };
    case 'login-failed':
    case 'login-incomplete':
      return {
        title: 'Sign-in didn’t finish',
        description:
          'Claude Code stopped before you were signed in. Try again, or sign in from a terminal.',
        steps: [SIGN_IN],
      };
    case 'start-failed':
      return {
        title: 'Claude Code couldn’t start',
        description:
          'Boxy found Claude Code but couldn’t run it. Check that it runs in a terminal, then try again.',
        steps: [{label: 'Check Claude Code', command: 'claude --version'}],
      };
    case 'wrong-account':
      return {
        title: 'Claude Code is on another account',
        description:
          'It’s signed in to a different Claude account than this connection. Sign in with the right one, then try again.',
        steps: [SIGN_IN],
      };
    case 'no-status':
      return {
        title: 'Claude Code didn’t answer',
        description:
          'It didn’t say whether it’s signed in. Check it in a terminal, then try again.',
        steps: [{label: 'Check sign-in', command: 'claude auth status'}],
      };
  }
}

/** Setup steps shown in place of the raw error when Claude plan sign-in can't use Claude Code. */
export function ClaudeCliHelp({
  issue,
  className,
}: {
  issue: ClaudeCliIssue;
  className?: string;
}): React.JSX.Element {
  const {title, description, steps} = copy(issue.problem);

  return (
    <div
      role="alert"
      className={cn(
        'mt-5 w-full rounded-[12px] border border-hairline bg-surface-card/70 p-3.5 text-left',
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-hairline bg-surface text-muted-ink">
          <TerminalIcon className="size-3.5" />
        </div>
        <div className="min-w-0">
          <div className="text-[13.5px] font-medium text-ink">{title}</div>
          <p className="mt-0.5 text-[12.5px] leading-relaxed text-muted-soft">
            {description}
          </p>
        </div>
      </div>

      <ol className="mt-3 flex flex-col gap-2.5">
        {steps.map((step, i) => (
          <li key={step.command} className="flex flex-col gap-1.5">
            {steps.length > 1 && (
              <span className="flex items-center gap-2 text-[12px] text-muted-ink">
                <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-floor-hover text-[10px] font-medium tabular-nums text-ink">
                  {i + 1}
                </span>
                {step.label}
              </span>
            )}
            <div className="flex items-center gap-1 rounded-lg border border-hairline-soft bg-canvas py-1 pr-1 pl-3">
              <code className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">
                {step.command}
              </code>
              <CopyButton
                text={step.command}
                label="Copy command"
                className="opacity-100"
              />
            </div>
          </li>
        ))}
      </ol>

      {issue.detail && (
        <details className="group mt-3">
          <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-[12px] text-muted-soft transition-colors hover:text-ink [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon className="size-3 transition-transform group-open:rotate-90" />
            Details
          </summary>
          <div className="mt-1.5 flex items-start gap-1 rounded-lg border border-hairline-soft bg-canvas py-1 pr-1 pl-3">
            <pre className="max-h-40 min-w-0 flex-1 overflow-auto py-1 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-muted-ink">
              {issue.detail}
            </pre>
            <CopyButton
              text={issue.detail}
              label="Copy details"
              className="opacity-100"
            />
          </div>
        </details>
      )}
    </div>
  );
}
