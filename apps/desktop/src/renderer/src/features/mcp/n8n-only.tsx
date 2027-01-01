import {TriangleAlertIcon} from 'lucide-react';

import {Button} from '@/components/ui/button';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';

import type {N8nOnlyClient} from './sign-in-clients';

const COPY: Record<N8nOnlyClient, {title: string; body: string; tip: string}> =
  {
    google: {
      title: 'Shared Google app is @n8n.io only',
      body: 'To sign in with any personal or external Google account, add your own Google OAuth client in OAuth clients below.',
      tip: 'Shared app is @n8n.io only. Configure your own Google OAuth client below for external accounts.',
    },
    slack: {
      title: 'Shared Slack app is n8n workspace only',
      body: 'To sign in with your own Slack workspace, add your own Slack OAuth client in OAuth clients below.',
      tip: 'Shared app is n8n workspace only. Configure your own Slack OAuth client below for external workspaces.',
    },
  };

export function N8nOnlyBadge({client}: {client: N8nOnlyClient}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex shrink-0 items-center gap-1 rounded-[5px] border border-warning-ink/20 bg-warning-soft px-1.5 py-px text-[10px] leading-[14px] font-medium text-warning-ink" />
        }
      >
        Coming soon
      </TooltipTrigger>
      <TooltipContent side="top">{COPY[client].tip}</TooltipContent>
    </Tooltip>
  );
}

export function N8nOnlyNotice({
  client,
  actionLabel,
  onAction,
  disabled,
}: {
  client: N8nOnlyClient;
  actionLabel?: string;
  onAction?: () => void;
  disabled?: boolean;
}) {
  const {title, body} = COPY[client];

  return (
    <div
      role="note"
      className="flex flex-col gap-2.5 rounded-[12px] border border-warning-ink/15 bg-warning-soft px-3.5 py-2.5"
    >
      <div className="flex items-start gap-2.5">
        <TriangleAlertIcon
          size={14}
          className="mt-0.5 shrink-0 text-warning-ink"
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="type-small font-medium text-ink">{title}</p>
          <p className="type-caption text-pretty text-muted-ink">{body}</p>
        </div>
      </div>
      {actionLabel && onAction && (
        <div className="flex items-center justify-end gap-2">
          <Button
            size="xs"
            variant="outline"
            onClick={onAction}
            disabled={disabled}
          >
            {actionLabel}
          </Button>
        </div>
      )}
    </div>
  );
}
