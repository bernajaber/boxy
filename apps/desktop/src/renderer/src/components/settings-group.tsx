import {ArrowLeftIcon} from 'lucide-react';
import type {ComponentProps, ReactNode} from 'react';

import {cn} from '@/lib/utils';

/**
 * Settings pages share one look: a small title and description per section, then a soft card whose rows put a
 * label and description on the left and one control on the right, separated by inset hairlines.
 */
function SettingsGroup({className, ...props}: ComponentProps<'section'>) {
  return (
    <section
      className={cn('flex flex-col gap-3 [&+&]:mt-5', className)}
      {...props}
    />
  );
}

/**
 * The title row: the title (and hint), then actions pushed to the right. Actions that don't fit beside the text go
 * under it: that depends on the room the row has, which a sidebar can take from a wide window.
 */
function SettingsGroupHead({className, ...props}: ComponentProps<'div'>) {
  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-2 [&>.flex-1]:basis-56',
        className,
      )}
      {...props}
    />
  );
}

function SettingsGroupTitle({className, ...props}: ComponentProps<'h2'>) {
  return (
    <h2
      className={cn('type-small font-semibold text-ink', className)}
      {...props}
    />
  );
}

function SettingsGroupHint({className, ...props}: ComponentProps<'p'>) {
  return (
    <p className={cn('type-small text-muted-ink', className)} {...props} />
  );
}

/**
 * A section of the Settings page: its title and hint in a rail on the left, its controls on the right, with a
 * hairline between sections. Stacks into one column when the page is narrow (needs an `@container/settings` above it).
 */
function SettingsSection({
  title,
  hint,
  hintTitle,
  actions,
  children,
  className,
  ...props
}: Omit<ComponentProps<'section'>, 'title'> & {
  title: ReactNode;
  hint?: ReactNode;
  /** A tooltip on the hint, e.g. the file the section's settings come from. */
  hintTitle?: string;
  /** Controls over the section's content, such as search or an add button. */
  actions?: ReactNode;
}) {
  return (
    <section
      data-settings-section={typeof title === 'string' ? title : undefined}
      className={cn(
        'grid grid-cols-1 items-start gap-x-10 gap-y-3 border-t border-hairline-soft py-6 @3xl/settings:grid-cols-[220px_minmax(0,1fr)]',
        className,
      )}
      {...props}
    >
      <div className="flex flex-col gap-1 @3xl/settings:pt-1">
        <SettingsGroupTitle>{title}</SettingsGroupTitle>
        {hint && (
          <SettingsGroupHint title={hintTitle} className="text-pretty">
            {hint}
          </SettingsGroupHint>
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        {actions && (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        )}
        {children}
      </div>
    </section>
  );
}

/** The number of items in a group, placed after its title. */
function SettingsCount({className, ...props}: ComponentProps<'span'>) {
  return (
    <span
      className={cn('type-small text-muted-ink tabular-nums', className)}
      {...props}
    />
  );
}

/** A soft card holding a group's rows; rows inside are inset, with hairlines between them. */
function SettingsCard({className, ...props}: ComponentProps<'div'>) {
  return (
    <div
      data-slot="settings-card"
      className={cn(
        'flex flex-col rounded-(--radius-card) border border-hairline raised px-5 max-md:px-3.5',
        // ItemRows (MCP servers, skills) follow the card's inset instead of their own padding.
        '[&>[data-slot=item-row]]:px-0 [&>[data-slot=item-row]]:py-4 [&>[data-slot=item-row]]:hover:bg-transparent',
        '[&>[data-slot=item-row]+[data-slot=item-row]]:border-t [&>[data-slot=item-row]+[data-slot=item-row]]:border-hairline-soft',
        className,
      )}
      {...props}
    />
  );
}

/** One setting: what it is on the left, its control on the right, or under it when the row is too narrow for both. */
function SettingsRow({
  title,
  description,
  descriptionId,
  icon,
  controlClassName,
  children,
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'title'> & {
  title: ReactNode;
  description?: ReactNode;
  descriptionId?: string;
  /** Shown before the title, e.g. a logo. */
  icon?: ReactNode;
  controlClassName?: string;
}) {
  return (
    <div
      data-settings-row={typeof title === 'string' ? title : undefined}
      className={cn(
        'flex min-h-16 flex-wrap items-center gap-x-6 gap-y-2.5 py-4 max-md:min-h-14 max-md:gap-x-4 max-md:py-3.5 [&+&]:border-t [&+&]:border-hairline-soft',
        className,
      )}
      {...props}
    >
      {icon && <div className="-mr-3 flex shrink-0">{icon}</div>}
      <div className="flex min-w-0 flex-1 basis-40 flex-col gap-0.5">
        <div className="type-small font-medium text-ink">{title}</div>
        {description && (
          <div
            id={descriptionId}
            className="type-small text-pretty text-muted-ink"
          >
            {description}
          </div>
        )}
      </div>
      {children && (
        <div
          className={cn(
            'flex max-w-full min-w-0 flex-wrap items-center gap-2',
            controlClassName,
          )}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * A settings page's title and description, with a Back link above when it sits under another page. Where it sits is
 * already in the title bar's breadcrumbs, so the page only offers the way back.
 */
function SettingsHeader({
  title,
  description,
  onBack,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  onBack?: () => void;
  children?: ReactNode;
}) {
  return (
    <header className="mb-3 flex flex-col gap-5">
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          className="-ml-1 flex items-center gap-1 self-start rounded-(--radius-xs) px-1 type-small text-muted-ink transition-colors hover:text-ink"
        >
          <ArrowLeftIcon size={13} />
          Back
        </button>
      )}
      <div className="flex items-center gap-3 max-md:flex-wrap">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h1 className="type-body-strong text-ink">{title}</h1>
          {description && (
            <p className="type-small text-muted-ink">{description}</p>
          )}
        </div>
        {children}
      </div>
    </header>
  );
}

export {
  SettingsCard,
  SettingsCount,
  SettingsGroup,
  SettingsGroupHead,
  SettingsGroupHint,
  SettingsGroupTitle,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
};
