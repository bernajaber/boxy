import {TriangleAlertIcon} from 'lucide-react';

import {Button} from '@/components/ui/button';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';

import type {N8nOnlyClient} from './sign-in-clients';

const COPY: Record<
  N8nOnlyClient,
  {
    title: string;
    bodyInline: string;
    bodyElsewhere: string;
    bodyCloud: string;
    tip: string;
  }
> = {
  google: {
    title: 'Shared Google app is @n8n.io only',
    bodyInline:
      'To sign in with any personal or external Google account, add your own Google OAuth client in OAuth clients below.',
    bodyElsewhere:
      'To sign in with any personal or external Google account, configure your own Google OAuth client in Settings → MCP → OAuth clients.',
    bodyCloud:
      'Public Google access is on the way. Right now, the shared app only works with @n8n.io accounts; own-client OAuth configuration is available in the desktop app.',
    tip: 'Shared app is @n8n.io only. Configure your own Google OAuth client on desktop for external accounts.',
  },
  slack: {
    title: 'Shared Slack app is n8n workspace only',
    bodyInline:
      'To sign in with your own Slack workspace, add your own Slack OAuth client in OAuth clients below.',
    bodyElsewhere:
      'To sign in with your own Slack workspace, configure your own Slack OAuth client in Settings → MCP → OAuth clients.',
    bodyCloud:
      'Public Slack access is on the way. Right now, the shared app only works in the n8n workspace; own-client OAuth configuration is available in the desktop app.',
    tip: 'Shared app is n8n workspace only. Configure your own Slack OAuth client on desktop for external workspaces.',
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
  inlineConfig = false,
  canConfigureLocalClients = true,
}: {
  client: N8nOnlyClient;
  actionLabel?: string;
  onAction?: () => void;
  disabled?: boolean;
  /** True when rendered on Settings → MCP where OAuth clients sits directly below. */
  inlineConfig?: boolean;
  /** False on cloud-only hosts where local OAuth configuration is unavailable. */
  canConfigureLocalClients?: boolean;
}) {
  const {title, bodyInline, bodyElsewhere, bodyCloud} = COPY[client];
  const body = !canConfigureLocalClients
    ? bodyCloud
    : inlineConfig
      ? bodyInline
      : bodyElsewhere;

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

/** Shown on cloud-only hosts when a server needs an OAuth client that isn't available through the broker. */
export function CloudClientUnavailableNotice() {
  return (
    <div
      role="note"
      className="flex items-start gap-2.5 rounded-[12px] border border-warning-ink/15 bg-warning-soft px-3.5 py-2.5"
    >
      <TriangleAlertIcon
        size={14}
        className="mt-0.5 shrink-0 text-warning-ink"
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="type-small font-medium text-ink">
          Desktop app required for own OAuth clients
        </p>
        <p className="type-caption text-pretty text-muted-ink">
          This service needs an OAuth client that isn’t enabled on this cloud
          host. Configure your own OAuth client in the Boxy desktop app.
        </p>
      </div>
    </div>
  );
}
