import {type Bot, type BotRoutine} from '@n8n-werk/protocol/host-api/bots';
import {CalendarClockIcon, Settings2Icon} from 'lucide-react';
import type {ComponentProps, ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {menuMetaClass} from '@/components/ui/menu-styles';
import {PixelDither} from '@/features/home/home';

import {BotFace} from './bot-face';
import {routineLine, routineScheduleLabel, runRoutineNow} from './run-routine';

/** The job's first line, for places with room for one. */
function jobLine(bot: Bot): string {
  return bot.job.trim().split('\n')[0] ?? '';
}

/** A bot's conversation before anything is in it: who it is, what it does on its own, and the box to talk to it. */
export function BotHello({
  bot,
  composer,
  waiting,
  onSettings,
}: {
  bot: Bot;
  composer: ReactNode;
  waiting?: ReactNode;
  onSettings: () => void;
}) {
  const routines = bot.routines.filter(r => r.prompt.trim());

  return (
    <div className="relative isolate flex min-h-full w-full animate-[rise-in_300ms_var(--ease-out)] flex-col pt-8">
      <PixelDither />
      <div className="flex flex-1 flex-col items-center justify-center gap-5 px-8 py-10 text-center max-md:px-4 max-md:py-6">
        <BotFace face={bot.face} shape={bot.shape} size={72} seed={bot.id} />
        <div className="flex max-w-[480px] flex-col items-center gap-1.5">
          <h1 className="text-[20px] leading-tight font-normal text-ink">
            {bot.name}
          </h1>
          {jobLine(bot) && (
            <p className="line-clamp-3 type-body text-muted-ink">
              {jobLine(bot)}
            </p>
          )}
          <Button
            variant="ghost"
            size="xs"
            className="mt-1 text-muted-ink"
            onClick={onSettings}
          >
            <Settings2Icon size={12} />
            Settings
          </Button>
        </div>
      </div>

      <div className="w-full overflow-hidden md:[scrollbar-gutter:stable_both-edges]">
        <div className="mx-auto w-full max-w-(--content-width) px-8 pb-4 max-md:px-4">
          {waiting}
          {routines.length > 0 && (
            <section className="flex flex-col">
              <h2 className="px-1 pb-1 type-caption text-muted-soft">
                On its own
              </h2>
              <ul className="flex flex-col divide-y divide-hairline-soft">
                {routines.map(r => (
                  <li key={r.id}>
                    <button
                      type="button"
                      className="flex w-full items-center gap-2.5 px-1 py-2 text-left text-[13px] text-muted-ink transition-colors hover:text-ink"
                      title="Run it now"
                      onClick={() => runRoutineNow(bot, r)}
                    >
                      <CalendarClockIcon size={14} className="shrink-0" />
                      <span className="min-w-0 flex-1 truncate">
                        {r.prompt.split('\n')[0]}
                      </span>
                      <span className="shrink-0 type-small text-muted-soft">
                        {routineScheduleLabel(r)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
      {composer}
    </div>
  );
}

/**
 * Pinned over a bot's conversation as it scrolls: whose it is, on a frosted pill with the bot's icon as a round avatar.
 * Clicking it opens the bot's settings, or, when the bot has routines, a menu of them to run now beside Settings.
 */
export function BotHeader({
  bot,
  onSettings,
  onRunRoutine,
  busyReason,
}: {
  bot: Bot;
  onSettings: () => void;
  onRunRoutine?: (routine: BotRoutine) => void;
  /** Why the bot can't take a routine now, or undefined when it can. */
  busyReason?: string;
}) {
  const routines = onRunRoutine
    ? bot.routines.filter(r => r.prompt.trim())
    : [];

  if (routines.length === 0) return <BotPill bot={bot} onClick={onSettings} />;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<BotPill bot={bot} />} />
      <DropdownMenuContent align="center" className="min-w-60 max-w-96">
        <DropdownMenuItem onClick={onSettings}>
          <Settings2Icon size={13} />
          Settings
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel className="whitespace-normal">
            {busyReason ?? 'Run now'}
          </DropdownMenuLabel>
          {routines.map(r => (
            <DropdownMenuItem
              key={r.id}
              disabled={busyReason !== undefined}
              onClick={() => onRunRoutine?.(r)}
            >
              <CalendarClockIcon size={13} />
              <span className="min-w-0 flex-1 truncate">{routineLine(r)}</span>
              <span className={menuMetaClass}>{routineScheduleLabel(r)}</span>
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The header's frosted pill; also the menu's trigger, which passes its own props through. */
function BotPill({bot, ...props}: {bot: Bot} & ComponentProps<'button'>) {
  return (
    <button
      type="button"
      title={jobLine(bot) || 'Bot settings'}
      {...props}
      className="group pointer-events-auto flex h-9 max-w-full cursor-pointer items-center gap-2 rounded-full bg-[color-mix(in_oklab,var(--color-surface)_88%,var(--color-ink))]/90 pr-4 pl-1.5 text-[13px] font-medium tracking-[-0.005em] text-ink shadow-[0_1px_0_0_rgb(255_255_255/0.08)_inset,0_10px_28px_-6px_rgb(0_0_0/0.45),0_2px_6px_-1px_rgb(0_0_0/0.25)] ring-1 ring-hairline-strong transition-[background-color,box-shadow] duration-150 hover:bg-[color-mix(in_oklab,var(--color-surface)_84%,var(--color-ink))] supports-backdrop-filter:backdrop-blur-xl supports-backdrop-filter:backdrop-saturate-150"
    >
      <BotFace face={bot.face} shape={bot.shape} size={24} seed={bot.id} />
      <span className="truncate">{bot.name}</span>
    </button>
  );
}
