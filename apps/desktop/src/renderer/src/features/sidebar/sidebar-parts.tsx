import type {ComponentProps, ReactNode} from 'react';

import {ChevronDownIcon, ChevronLeftIcon} from '@/components/icons';
import {Button} from '@/components/ui/button';
import {Kbd} from '@/components/ui/kbd';
import {ROW_TARGET} from '@/features/vim/nav-targets';
import {cn} from '@/lib/utils';

import {moveSidebarThread} from './thread-nav';

/** The sidebar column. */
function SidebarFrame({className, ...props}: ComponentProps<'div'>) {
  return (
    // The background shorthand also overrides any image layers a theme gives [data-chrome].
    <div
      data-chrome="sidebar"
      className={cn(
        'flex h-full w-(--sidebar-width,250px) flex-col border-r border-hairline-soft [background:var(--color-canvas)]',
        className,
      )}
      {...props}
    />
  );
}

/**
 * The column's header: what it shows (Home, a project, Settings), with an optional icon before the name and actions at
 * the end. The app's logo sits on the rail, so the column names its subject instead.
 */
function SidebarTop({
  title,
  icon,
  actions,
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & {
  title: ReactNode;
  icon?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      className={cn(
        // 16px in from each side: the icon and title line up with the rows' icons and text, the actions with theirs.
        'flex h-12 shrink-0 items-center gap-2 pr-3 pl-4 select-none',
        className,
      )}
      {...props}
    >
      {icon}
      <h1 className="min-w-0 flex-1 truncate type-body font-medium text-ink">
        {title}
      </h1>
      {actions && <span className="flex items-center gap-px">{actions}</span>}
    </div>
  );
}

/** The header's icon for a page with no icon of its own (Recent, Bots): the rail button's icon, bare, in the rows' 16px icon slot. */
function SidebarTopGlyph({children}: {children: ReactNode}) {
  return (
    <span
      aria-hidden
      className="flex size-4 shrink-0 items-center justify-center text-body-strong"
    >
      {children}
    </span>
  );
}

/** The row of a column's own pages (Overview, Board) under its header, above the scrolling list. */
function SidebarPages({className, ...props}: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'grid shrink-0 gap-1 border-b border-hairline-soft px-2 pb-2',
        className,
      )}
      {...props}
    />
  );
}

/** One of a column's own pages in `SidebarPages`: icon and name, centred, lit while it's open. */
function SidebarPageButton({
  active,
  className,
  ...props
}: ComponentProps<'button'> & {active?: boolean}) {
  return (
    <button
      type="button"
      aria-current={active ? 'page' : undefined}
      className={cn(
        'flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-(--radius-sm) px-2 text-[12px] font-medium transition-colors duration-(--duration-fast) [&_svg]:shrink-0',
        active
          ? 'bg-selected text-ink'
          : 'bg-hairline-soft/40 text-muted-ink hover:bg-floor-hover hover:text-ink',
        className,
      )}
      {...props}
    />
  );
}

/** The caption a column's list opens with (THREADS, BOTS), with its actions at the end. */
function SidebarCaption({
  children,
  actions,
}: {
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex h-7 items-center justify-between pr-1">
      <span className="pl-2 type-caption font-medium uppercase tracking-wide text-muted-soft">
        {children}
      </span>
      {actions && <span className="flex items-center gap-0.5">{actions}</span>}
    </div>
  );
}

/**
 * A full-width row for an app-level action: new project, settings, a settings tab. In Vim-style navigation, under the
 * keyboard it looks as a thread's row does (`SidebarRow`): the pointer's fill, and the focus ring inside its edge.
 * Without it, the button's own focus ring.
 */
function SidebarNav({
  active,
  className,
  ...props
}: ComponentProps<typeof Button> & {active?: boolean}) {
  return (
    <Button
      variant="ghost"
      // A row the keyboard moves to in Vim-style navigation.
      {...ROW_TARGET}
      className={cn(
        'flex h-[30px] w-full cursor-pointer justify-start gap-2 rounded-(--radius-sm) border-0 px-2 text-left type-small font-medium text-body-strong transition-[background-color,color] duration-(--duration-fast) ease-(--ease-out) hover:bg-floor-hover hover:text-ink aria-expanded:bg-transparent aria-expanded:text-body-strong [&_svg]:text-muted-ink hover:[&_svg]:text-ink',
        'vim:focus-visible:text-ink vim:focus-visible:ring-0 vim:focus-visible:outline-(length:--focus-ring-width) vim:focus-visible:outline-offset-[calc(var(--focus-ring-width)*-1)] vim:focus-visible:outline-focus-ring vim:focus-visible:outline-solid vim:focus-visible:[&_svg]:text-ink',
        !active && 'vim:focus-visible:bg-floor-hover',
        active &&
          'selected bg-selected text-ink hover:bg-selected hover:text-ink [&_svg]:text-ink hover:[&_svg]:text-ink',
        className,
      )}
      {...props}
    />
  );
}

/** A small icon button: hide sidebar, new project, and the row actions. */
function SidebarAction({className, ...props}: ComponentProps<typeof Button>) {
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className={cn(
        'cursor-pointer rounded-(--radius-xs) border-0 text-muted-ink hover:bg-floor-hover hover:text-ink aria-expanded:bg-transparent aria-expanded:text-muted-ink',
        className,
      )}
      {...props}
    />
  );
}

/**
 * The column's scrolling body. Its scrollbar's 8px track always stands in for the right padding, so the rows sit 8px
 * from each side whether or not the list is long enough to scroll.
 */
function SidebarScroll({
  className,
  onKeyDown,
  ...props
}: ComponentProps<'nav'>) {
  return (
    <nav
      className={cn(
        'flex-1 overflow-y-auto pb-4 pl-2 [scrollbar-gutter:stable] [&::-webkit-scrollbar]:w-2 [&::-webkit-scrollbar-thumb]:border-2',
        className,
      )}
      onKeyDown={e => {
        onKeyDown?.(e);
        moveSidebarThread(e);
      }}
      {...props}
    />
  );
}

/** A section's caption; `action` sits at its right end, e.g. a + that adds to the section. */
function SidebarSection({
  className,
  action,
  ...props
}: ComponentProps<'h2'> & {action?: ReactNode}) {
  const caption = (
    <h2
      className={cn(
        'mt-3 mb-1 px-2 type-caption font-medium uppercase tracking-wide text-muted-soft',
        action && 'm-0',
        !action && className,
      )}
      {...props}
    />
  );

  if (!action) return caption;

  return (
    <div
      className={cn(
        'mt-3 mb-1 flex h-6 items-center justify-between pr-1',
        className,
      )}
    >
      {caption}
      {action}
    </div>
  );
}

/**
 * The sidebar's spacing, which every part follows: boxes (rows, buttons, the Local/Cloud switch) sit 8px in from each
 * side, so text and leading icons line up 16px in; trailing icon actions end 12px in, like the header's; and a section
 * starts with a full-strength hairline, 4px of space and a 28px caption row (`SidebarFoldRow`).
 */

/** A foldable section's caption row: the fold on the left, actions on the right, 16px and 12px in. */
function SidebarFoldRow({className, ...props}: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'flex h-7 items-center justify-between pr-1 pl-2',
        className,
      )}
      {...props}
    />
  );
}

/** A section's caption that folds it: its name, a count, and a chevron that turns as it opens (Closed, Bots). */
function SidebarFold({
  open,
  count,
  className,
  children,
  ...props
}: ComponentProps<'button'> & {open: boolean; count?: number}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      className={cn(
        'flex cursor-pointer items-center gap-1 type-caption font-medium tracking-wide text-muted-soft uppercase hover:text-ink',
        className,
      )}
      {...props}
    >
      {children}
      {count !== undefined && (
        <span className="font-normal tabular-nums">{count}</span>
      )}
      <ChevronDownIcon
        size={12}
        aria-hidden
        className={cn(
          'transition-transform duration-(--duration-fast) ease-(--ease-out) motion-reduce:transition-none',
          !open && '-rotate-90',
        )}
      />
    </button>
  );
}

/**
 * A project or thread row. Its actions show on hover or focus, over the timestamp. A `header` row (a project, branch or
 * worktree) is never filled, so a fill always means a thread: the selected one, or the one under the pointer or the
 * keyboard.
 *
 * In Vim-style navigation, which moves the keyboard from row to row, its focus is shown on the whole row rather than on
 * the button in it (`SidebarRowMain`): the row's actions and status mark sit beside that button, so a ring around it
 * alone cuts the row in two. It's drawn inside the row, because the list clips what's outside it. Without Vim-style
 * navigation the button keeps its own focus ring.
 */
function SidebarRow({
  active,
  header,
  className,
  ...props
}: ComponentProps<'div'> & {active?: boolean; header?: boolean}) {
  return (
    <div
      data-active={active || undefined}
      className={cn(
        'group/row relative flex h-[30px] items-center rounded-(--radius-sm) text-body-strong transition-[background-color] duration-(--duration-fast) ease-(--ease-out)',
        'vim:has-[[data-row-main]:focus-visible]:text-ink vim:has-[[data-row-main]:focus-visible]:outline-(length:--focus-ring-width) vim:has-[[data-row-main]:focus-visible]:outline-offset-[calc(var(--focus-ring-width)*-1)] vim:has-[[data-row-main]:focus-visible]:outline-focus-ring vim:has-[[data-row-main]:focus-visible]:outline-solid',
        !header &&
          'hover:bg-floor-hover has-data-popup-open:bg-floor-hover data-active:has-data-popup-open:bg-selected',
        !header &&
          !active &&
          'vim:has-[[data-row-main]:focus-visible]:bg-floor-hover',
        active &&
          (header
            ? 'text-ink'
            : 'selected bg-selected text-ink hover:bg-selected'),
        className,
      )}
      {...props}
    />
  );
}

function SidebarRowMain({className, ...props}: ComponentProps<'button'>) {
  return (
    <button
      type="button"
      // A row the keyboard moves to in Vim-style navigation.
      {...ROW_TARGET}
      // In Vim-style navigation its focus is drawn by the row it's in (`SidebarRow`).
      data-row-main
      className={cn(
        'flex h-full min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 text-left type-small vim:focus-visible:outline-none',
        className,
      )}
      {...props}
    />
  );
}

/**
 * A row's actions. On a `header` row, which has no fill, they fade into the sidebar's background instead. `inline` ones
 * take their place in the row instead of covering its end, so a thread's status mark or age after them stays in view.
 */
function SidebarRowActions({
  header,
  inline,
  className,
  ...props
}: ComponentProps<'span'> & {header?: boolean; inline?: boolean}) {
  return (
    // Hover, keyboard focus or an open menu shows them; a click doesn't, so a thread just opened doesn't keep its
    // actions up. Out of sight they're visually hidden rather than display:none, so they stay focusable: Tab blurs the
    // row before it focuses the row's first action, and in that instant nothing in the row has focus, so an action
    // hidden then can't take focus and it fell to the page instead.
    <span
      data-row-actions=""
      className="sr-only flex shrink-0 group-hover/row:not-sr-only has-[:focus-visible]:not-sr-only has-data-popup-open:not-sr-only"
    >
      {inline ? (
        <span
          className={cn('mr-1 flex items-center gap-px', className)}
          {...props}
        />
      ) : (
        <OverlayActions header={header} className={className} {...props} />
      )}
    </span>
  );
}

function OverlayActions({
  header,
  className,
  ...props
}: ComponentProps<'span'> & {header?: boolean}) {
  return (
    <span
      className={cn(
        'absolute inset-y-0 right-1 flex items-center gap-px pl-3',
        // Leave room for the row's indicator dot on the right so it stays visible and clickable on hover: its 16px
        // slot and the row's 8px padding, plus 4px so 8px lies between the dot and the last action's box.
        'group-has-[[data-need]]/row:right-7',
        header
          ? 'bg-[linear-gradient(to_right,transparent,var(--color-canvas)_10px)] [&_svg]:text-muted-ink'
          : 'bg-[linear-gradient(to_right,transparent,var(--color-floor-hover)_10px),linear-gradient(to_right,transparent,var(--color-canvas)_10px)]',
        // The selected fill is see-through in some themes, so the fade lays it over the sidebar's own colour; on its
        // own, the title would show through under the actions.
        'group-data-active/row:bg-[linear-gradient(to_right,transparent,var(--color-surface)_10px),linear-gradient(to_right,transparent,var(--color-canvas)_10px)]',
        className,
      )}
      {...props}
    />
  );
}

function SidebarLabel({className, ...props}: ComponentProps<'span'>) {
  return (
    <span className={cn('min-w-0 flex-1 truncate', className)} {...props} />
  );
}

function SidebarMeta({className, ...props}: ComponentProps<'span'>) {
  return (
    <span
      className={cn(
        'shrink-0 type-caption font-normal text-muted-soft tabular-nums',
        className,
      )}
      {...props}
    />
  );
}

/**
 * Return bar docked at the foot of a takeover sidebar (Settings, Tasks, Memory, Scratchpad, Workspace settings,
 * Review, Context, and artifact/code-guide sidebars). Sits level with the Settings button at the bottom of the app rail
 * and advertises the Escape shortcut.
 */
function SidebarBackFooter({
  label,
  onClick,
  shortcut = 'Esc',
  className,
}: {
  label: string;
  onClick: () => void;
  shortcut?: string | null;
  className?: string;
}) {
  return (
    <div
      className={cn('shrink-0 border-t border-hairline-soft p-2', className)}
    >
      <SidebarNav
        onClick={onClick}
        title={label}
        className="h-8 text-muted-ink hover:text-ink"
      >
        <ChevronLeftIcon size={14} className="shrink-0" />
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {shortcut && <Kbd className="shrink-0 opacity-75">{shortcut}</Kbd>}
      </SidebarNav>
    </div>
  );
}

export {
  SidebarAction,
  SidebarBackFooter,
  SidebarCaption,
  SidebarFold,
  SidebarFoldRow,
  SidebarFrame,
  SidebarLabel,
  SidebarMeta,
  SidebarNav,
  SidebarPageButton,
  SidebarPages,
  SidebarRow,
  SidebarRowActions,
  SidebarRowMain,
  SidebarScroll,
  SidebarSection,
  SidebarTop,
  SidebarTopGlyph,
};
