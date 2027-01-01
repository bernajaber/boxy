import type {ModelCapabilities} from '@n8n-werk/protocol/host-api/types';
import {AlertTriangleIcon} from 'lucide-react';

import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {cn} from '@/lib/utils';

/**
 * Compact capability indicators for local and OpenAI-compatible models:
 * shows Vision / Reasoning / Structured output pills and a clear warning when
 * tool calling is known to be unsupported (required for Werk's agent loop).
 */
export function ModelCapabilityBadges({
  capabilities,
  compact = false,
  className,
}: {
  capabilities?: ModelCapabilities;
  compact?: boolean;
  className?: string;
}) {
  if (!capabilities) return null;

  const noTools = capabilities.tools === false;
  const pills: {label: string; title: string}[] = [];

  if (capabilities.tools === true && !compact) {
    pills.push({label: 'Tools', title: 'Supports tool and function calling'});
  }

  if (capabilities.vision === true) {
    pills.push({label: 'Vision', title: 'Accepts image input'});
  }

  if (capabilities.reasoning === true && !compact) {
    pills.push({label: 'Reasoning', title: 'Supports thinking / reasoning'});
  }

  if (capabilities.structuredOutput === true && !compact) {
    pills.push({label: 'JSON', title: 'Supports structured JSON output'});
  }

  if (!noTools && pills.length === 0) return null;

  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1', className)}>
      {noTools && (
        <TooltipProvider delay={150}>
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="inline-flex shrink-0 items-center gap-1 rounded-sm bg-warning-soft px-1.5 py-0.5 text-[10px] leading-none font-medium text-warning-ink">
                  <AlertTriangleIcon className="size-2.5 shrink-0" />
                  {compact ? 'No tools' : 'No tool calling'}
                </span>
              }
            />
            <TooltipContent side="top" className="max-w-xs">
              This model did not report tool-calling support. Boxy&apos;s agent
              workflows rely on tool calls to read files, run commands, and use
              integrations.
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      )}
      {pills.map(p => (
        <span
          key={p.label}
          title={p.title}
          className="shrink-0 rounded-sm bg-surface-soft px-1.5 py-0.5 text-[10px] leading-none font-medium text-muted-ink ring-1 ring-hairline-soft ring-inset"
        >
          {p.label}
        </span>
      ))}
    </span>
  );
}
