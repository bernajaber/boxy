import {ArrowUpCircleIcon, MicIcon, PanelBottomIcon} from 'lucide-react';
import {
  type ComponentProps,
  createContext,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
} from 'react';

import {
  ChevronLeftIcon,
  ChevronRightIcon,
  SidebarIcon,
} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {ModStatusPills} from '@/features/mods';
import {useLatest} from '@/lib/hooks';
import {local} from '@/lib/host';
import {IS_MAC} from '@/lib/platform';
import {shortcutHint} from '@/lib/shortcuts';
import {cn} from '@/lib/utils';

import {panelShortcutLabel} from './panel-shortcut';
import type {PanelDock} from './panel-state';
import {useNavHistory} from './use-nav-history';

const History = createContext<ReturnType<typeof useNavHistory> | null>(null);

export function Navigation({
  params,
  historyRef,
  children,
}: {
  params: Parameters<typeof useNavHistory>;
  historyRef?: RefObject<ReturnType<typeof useNavHistory> | null>;
  children: ReactNode;
}): ReactNode {
  const history = useNavHistory(...params);
  const latest = useLatest(history);
  useEffect(() => {
    if (historyRef) historyRef.current = history;
  }, [historyRef, history]);

  useEffect(
    () => local()?.onNavHistory(direction => latest.current[direction]()),
    [latest],
  );

  return <History.Provider value={history}>{children}</History.Provider>;
}

/**
 * The draggable bar across the top of the window: the macOS window controls, the sidebar toggle, back and forward
 * between opened threads, then the breadcrumb (`children`), and on the right the right panel toggle.
 */
export function WindowBar({
  updateLabel,
  onUpdate,
  sidebarOpen,
  onToggleSidebar,
  panelOpen,
  panelDock = 'right',
  onTogglePanel,
  panelNeed,
  voiceActive,
  onToggleVoice,
  children,
}: {
  updateLabel?: string | null;
  onUpdate?: () => void;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  panelOpen: boolean;
  /** Where the panel sits, so its toggle shows and names that side. */
  panelDock?: PanelDock;
  /** Absent when the page has no right panel. */
  onTogglePanel?: () => void;
  /** Whether realtime voice control is active. */
  voiceActive?: boolean;
  /** Toggles realtime voice control. */
  onToggleVoice?: () => void;
  /**
   * The dot of the most urgent other thread needing you (waiting, interrupted, or finished and unread), and how many
   * do. With the panel closed its toggle wears the dot, so the Threads tab's signal isn't hidden with it.
   */
  panelNeed?: {count: number; dot: string} | null;
  /** Where you are: the breadcrumb and the thread's tabs. */
  children?: ReactNode;
}) {
  const history = useContext(History);
  const need =
    !panelOpen && onTogglePanel && panelNeed?.count ? panelNeed : null;

  const sidebarTitle = sidebarOpen ? 'Hide sidebar' : 'Show sidebar';
  const sidebarToggleShortcut = shortcutHint('toggle-sidebar');
  const backShortcut = shortcutHint('nav-back');
  const forwardShortcut = shortcutHint('nav-forward');
  const panelToggleShortcut = panelShortcutLabel('toggle', IS_MAC);
  const side = panelDock === 'bottom' ? 'bottom' : 'right';
  const toggleTitle = `${panelOpen ? 'Hide' : 'Show'} ${side} panel`;
  const PanelIcon = panelDock === 'bottom' ? PanelBottomIcon : SidebarIcon;
  const toggleNote = need
    ? `${need.count} ${need.count === 1 ? 'thread needs' : 'threads need'} you`
    : undefined;

  return (
    // The background shorthand also overrides any image layers a theme gives [data-chrome].
    <header
      data-chrome="bar"
      className="flex h-10 shrink-0 items-center gap-0.5 pr-2 wco:pr-[max(8px,calc(100vw-env(titlebar-area-x,0px)-env(titlebar-area-width,100vw)+8px))] select-none [background:var(--color-floor)] [-webkit-app-region:drag] [&_:is(button,input,[role=tab])]:[-webkit-app-region:no-drag]"
    >
      {/* As wide as the rail and the sidebar together, so the breadcrumb lines up with the page and follows the
          sidebar as it's resized. With the sidebar hidden it shrinks to fit its buttons. */}
      <div className="flex h-full w-[calc(var(--rail-width)+var(--sidebar-width))] shrink-0 items-center gap-0.5 overflow-hidden pl-2 wco:pl-[max(8px,env(titlebar-area-x,0px))] group-data-[sidebar=hidden]/app:w-[108px] darwin:pl-[84px] darwin:group-data-[sidebar=hidden]/app:w-[184px]">
        <Tooltip>
          <TooltipTrigger
            render={
              <BarButton
                onClick={onToggleSidebar}
                aria-label={sidebarTitle}
                aria-pressed={sidebarOpen}
              />
            }
          >
            <SidebarIcon size={15} />
          </TooltipTrigger>
          <TooltipContent side="bottom" align="start">
            <span>{sidebarTitle}</span>
            {sidebarToggleShortcut && (
              <TooltipShortcut>{sidebarToggleShortcut}</TooltipShortcut>
            )}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <BarButton
                onClick={history?.back}
                disabled={!history?.canGoBack}
                aria-label="Back"
              />
            }
          >
            <ChevronLeftIcon size={15} />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span>Back</span>
            {backShortcut && <TooltipShortcut>{backShortcut}</TooltipShortcut>}
          </TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger
            render={
              <BarButton
                onClick={history?.forward}
                disabled={!history?.canGoForward}
                aria-label="Forward"
              />
            }
          >
            <ChevronRightIcon size={15} />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span>Forward</span>
            {forwardShortcut && (
              <TooltipShortcut>{forwardShortcut}</TooltipShortcut>
            )}
          </TooltipContent>
        </Tooltip>
      </div>
      <div className="flex min-w-0 flex-1 items-center pl-2">{children}</div>
      <div className="flex h-full shrink-0 items-center gap-0.5">
        <ModStatusPills slot="windowbar" className="mr-1" />
        {updateLabel && onUpdate && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onUpdate}
            title="View release notes and restart options"
            className="mr-1 h-7 gap-1.5 rounded-md border border-hairline bg-surface/90 px-2.5 text-xs font-medium text-ink shadow-2xs hover:border-hairline hover:bg-floor-hover"
          >
            <ArrowUpCircleIcon size={13} className="text-success-ink" />
            {updateLabel}
          </Button>
        )}
        {onToggleVoice ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <BarButton
                  onClick={onToggleVoice}
                  aria-label={
                    voiceActive ? 'Stop voice control' : 'Start voice control'
                  }
                  aria-pressed={voiceActive}
                />
              }
            >
              <span className="relative flex">
                <MicIcon
                  className={cn(
                    'size-[15px]',
                    voiceActive ? 'text-attention-ink' : undefined,
                  )}
                />
                {voiceActive ? (
                  <span className="absolute -top-0.5 -right-0.5 size-1.5 rounded-full bg-cta animate-pulse" />
                ) : null}
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" align="end">
              <span>
                {voiceActive ? 'Stop voice control' : 'Voice control'}
              </span>
              <TooltipShortcut>{shortcutHint('voice-global')}</TooltipShortcut>
            </TooltipContent>
          </Tooltip>
        ) : null}
        <Tooltip>
          <TooltipTrigger
            render={
              <BarButton
                onClick={onTogglePanel}
                disabled={!onTogglePanel}
                aria-label={
                  toggleNote ? `${toggleTitle}, ${toggleNote}` : toggleTitle
                }
                aria-pressed={panelOpen}
              />
            }
          >
            {/* As on the Threads tab: the dot sits in a notch cut from the icon. The icon is mirrored, so the mask is
                drawn at the top left to land top right. */}
            <span className="relative flex">
              <PanelIcon
                size={15}
                className={cn(
                  // The bottom panel's icon is symmetrical, so mirroring it keeps the notch where the mask puts it.
                  '-scale-x-100',
                  need &&
                    '[mask-image:radial-gradient(circle_at_1px_1px,transparent_6px,black_6.5px)]',
                )}
              />
              {need && (
                <span
                  className={cn('absolute -top-0.5 -right-0.5', need.dot)}
                />
              )}
            </span>
          </TooltipTrigger>
          <TooltipContent
            side="bottom"
            align="end"
            className={cn(toggleNote && 'flex-col items-start gap-0.5')}
          >
            <div className="flex items-center gap-1.5">
              <span>{toggleTitle}</span>
              {panelToggleShortcut && (
                <TooltipShortcut>{panelToggleShortcut}</TooltipShortcut>
              )}
            </div>
            {toggleNote && (
              <span className="text-[11px] leading-3.5 font-normal text-muted-soft">
                {toggleNote}
              </span>
            )}
          </TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}

/**
 * Minimal draggable 40px top bar shown on desktop when the full `WindowBar` isn't mounted
 * (narrow/mobile layout in a zoomed desktop window, startup errors, or crash fallback), so
 * users can still drag the window and native window controls never cover content below it.
 */
export function DesktopDragBar() {
  return (
    <header
      data-chrome="bar"
      aria-hidden="true"
      className="hidden h-10 shrink-0 select-none [background:var(--color-floor)] [-webkit-app-region:drag] darwin:block wco:block"
    />
  );
}

function BarButton({className, ...props}: ComponentProps<typeof Button>) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={cn(
        'text-muted-ink hover:bg-floor-hover hover:text-ink',
        className,
      )}
      {...props}
    />
  );
}
