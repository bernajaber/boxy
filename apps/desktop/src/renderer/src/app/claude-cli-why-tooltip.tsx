import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';

export function ClaudeCliWhyTooltip() {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            className="ml-1 inline cursor-help text-muted-ink underline decoration-hairline underline-offset-2 transition-colors hover:text-ink hover:decoration-muted-ink"
          />
        }
      >
        Why?
      </TooltipTrigger>
      <TooltipContent
        side="bottom"
        align="start"
        sideOffset={8}
        // Above the notice stack (z-[9999]) and split menu (z-[10000]).
        positionerClassName="z-[10001]"
        className="max-w-[270px] px-3 py-2 text-[12px] font-normal leading-[1.45] text-ink"
      >
        Boxy runs the Claude CLI for subscription models. Updating it brings in
        newer fixes and models when available. You can update anytime in
        Settings › Models › Claude subscription.
      </TooltipContent>
    </Tooltip>
  );
}
