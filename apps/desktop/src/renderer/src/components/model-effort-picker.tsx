import type {
  CredentialSummary,
  FavoriteModel,
  ModelSummary,
} from '@n8n-werk/protocol';
import {CheckIcon, ChevronDownIcon, StarIcon, ZapIcon} from 'lucide-react';
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';

import {EffortIcon} from '@/components/icons';
import {ModelAuthBadge} from '@/components/model-auth-badge';
import {ModelCapabilityBadges} from '@/components/model-capability-badges';
import {Button} from '@/components/ui/button';
import {
  CommandFooter,
  CommandItem,
  CommandLabel,
  CommandMeta,
  CommandNote,
  CommandSearch,
  commandPanelClass,
} from '@/components/ui/command';
import {menuCheckableClass, menuCheckClass} from '@/components/ui/menu-styles';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {MobileSheet} from '@/features/mobile/mobile-sheet';
import {
  modelAuthBadge,
  modelGroupLabel,
} from '@/features/settings/credential-state';
import {
  bifrostRoute,
  capitalize,
  effectiveEffort,
  effortBars,
  formatTokens,
  matchesModelSearch,
} from '@/lib/model-format';
import {useIsMobile} from '@/lib/use-is-mobile';
import {cn} from '@/lib/utils';

interface Row {
  id: string | null;
  model: ModelSummary | undefined;
  label: string;
  group: string | null;
  favorite?: FavoriteModel;
}

function RouteTag({model}: {model: ModelSummary | undefined}) {
  const route = model && bifrostRoute(model);

  return route ? (
    <span className="shrink-0 type-caption text-muted-soft">{route}</span>
  ) : null;
}

const effortLabel = (model: ModelSummary, level: string) =>
  model.reasoning?.via === 'toggle' ? `Reasoning ${level}` : capitalize(level);

/**
 * The app's one model menu, used by the composer and bots: a searchable list of models by provider (after an optional
 * "follow the default" entry) beside a settings pane that always shows the chosen model's reasoning levels (and the
 * composer's context window), so model and effort are set in one view rather than a submenu per model. The pane
 * doesn't follow the pointer: crossing other rows on the way to it would swap it. A level equal to the model's own is
 * saved as null, "follow the model".
 */
export function ModelEffortPicker({
  models,
  credentials,
  defaultModelId,
  modelId,
  effort,
  fast,
  defaultLabel,
  favorites,
  onToggleFavorite,
  onChange,
  extra,
  mobileExtra,
  footer,
  mobileFooter,
  align = 'start',
  className,
  openSignal,
}: {
  models: readonly ModelSummary[];
  /** Saved credentials, used to show subtle plan / API key badges when relevant. */
  credentials?: readonly CredentialSummary[];
  /** The model a null `modelId` follows. */
  defaultModelId: string | null;
  modelId: string | null;
  effort: string | null;
  /** Whether fast mode is active for the selected model, shown as a subtle indicator on the trigger. */
  fast?: boolean;
  /** What the "follow the default" entry and the trigger say when `modelId` is null; without it there's no such entry. */
  defaultLabel?: string;
  /** Models pinned at the top of the list, with their saved effort and context window defaults. */
  favorites?: readonly FavoriteModel[];
  /** Toggles a model's favorite state in place without closing the picker. */
  onToggleFavorite?: (modelId: string) => void;
  onChange: (next: {modelId: string | null; effort: string | null}) => void;
  /** More of the settings pane under the effort levels, e.g. the composer's context window, built from PickerSection and PickerOption. */
  extra?: (model: ModelSummary) => ReactNode;
  /** Mobile sheet equivalent of `extra`, rendered inline under the selected model's effort pills. */
  mobileExtra?: (model: ModelSummary) => ReactNode;
  /** An action at the foot of the picker, e.g. "Add model…", called with a close helper. */
  footer?: (close: () => void) => ReactNode;
  /** Mobile sheet equivalent of `footer`, called with a close helper. */
  mobileFooter?: (close: () => void) => ReactNode;
  /** Which edge of the trigger the menu lines up with: "end" for a picker at the right of a settings row. */
  align?: 'start' | 'end';
  className?: string;
  /** Incrementing this opens the picker programmatically (e.g. from a safety notice's Switch model button). */
  openSignal?: number;
}) {
  const isMobile = useIsMobile();
  const [sheetOpen, setSheetOpen] = useState(false);
  const model = models.find(m => m.id === (modelId ?? defaultModelId));
  const level = effectiveEffort(model, effort);
  const fallback = models.find(m => m.id === defaultModelId);

  const pick = (id: string | null, m: ModelSummary | undefined, l?: string) =>
    onChange({modelId: id, effort: l && m && l !== m.effort ? l : null});

  const [open, setOpen] = useState(false);
  const [prevOpenSignal, setPrevOpenSignal] = useState(openSignal);

  if (openSignal !== prevOpenSignal) {
    setPrevOpenSignal(openSignal);

    if (openSignal) {
      if (isMobile) setSheetOpen(true);
      else setOpen(true);
    }
  }

  const [query, setQuery] = useState('');
  const [showAll, setShowAll] = useState(false);
  // The highlighted row, by pointer or keys; -1 once the pointer leaves the list, so only one row in the menu is lit.
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const favMap = new Map((favorites ?? []).map(f => [f.modelId, f]));
  const favoriteEntries = (favorites ?? [])
    .map(fav => {
      const m = models.find(x => x.id === fav.modelId);

      return m ? {fav, model: m} : null;
    })
    .filter((x): x is {fav: FavoriteModel; model: ModelSummary} => Boolean(x));

  const groupOf = (m: ModelSummary) => modelGroupLabel(m, credentials);
  const triggerAuthBadge =
    model && credentials ? modelAuthBadge(model, credentials) : null;

  const hasFavorites = favoriteEntries.length > 0;
  const favoriteProviders = [
    ...new Set(favoriteEntries.map(e => groupOf(e.model))),
  ];

  const groupedFavoriteEntries = favoriteProviders.flatMap(provider =>
    favoriteEntries.filter(e => groupOf(e.model) === provider),
  );

  const nonFavoriteModels = models.filter(m => !favMap.has(m.id));

  const q = query.trim().toLowerCase();
  const includeRest = !hasFavorites || showAll || Boolean(q);
  const all: Row[] = [
    ...(defaultLabel !== undefined
      ? [{id: null, model: fallback, label: defaultLabel, group: null}]
      : []),
    ...(hasFavorites
      ? groupedFavoriteEntries.map(({fav, model: m}) => ({
          id: m.id,
          model: m,
          label: m.name,
          group: 'Favorites',
          favorite: fav,
        }))
      : []),
    ...(includeRest ? (hasFavorites ? nonFavoriteModels : models) : []).map(
      m => ({
        id: m.id,
        model: m,
        label: m.name,
        group: groupOf(m),
      }),
    ),
  ];

  const rows = all.filter(r =>
    matchesModelSearch(
      q,
      r.label,
      r.group,
      r.model?.providerName,
      r.model?.modelId,
    ),
  );

  const groups = [...new Set(rows.map(r => r.group))].map(label => ({
    label,
    rows: rows.filter(r => r.group === label),
  }));

  const levels = model?.reasoning?.levels ?? [];

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-item="${active}"]`)
      ?.scrollIntoView({block: 'nearest'});
  }, [active]);

  const choose = (r: Row) => {
    pick(r.id, r.model, r.favorite?.effort ?? undefined);
  };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    const move = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;

    if (move && rows.length) {
      e.preventDefault();
      const from = active < 0 ? (move > 0 ? -1 : 0) : active;
      setActive((from + move + rows.length) % rows.length);
    } else if (e.key === 'Enter' && rows[active]) {
      e.preventDefault();
      choose(rows[active]);
    }
  };

  const triggerLabel =
    modelId === null
      ? (defaultLabel ?? model?.name ?? 'Choose a model')
      : (model?.name ?? 'A removed model');

  const triggerModel = modelId === null ? undefined : model;
  const triggerRoute = triggerModel && bifrostRoute(triggerModel);
  const triggerAriaLabel = [
    'Model',
    triggerLabel,
    triggerRoute,
    triggerAuthBadge,
  ]
    .filter(Boolean)
    .join(' ');

  if (isMobile) {
    const providers = [...new Set(models.map(groupOf))];
    const activeLevels = model?.reasoning?.levels ?? [];
    const activeEffort = model ? (effectiveEffort(model, effort) ?? '') : '';

    return (
      <>
        <Button
          variant="ghost"
          size="sm"
          className={cn(
            'min-w-0 max-w-full px-1.5 text-[0.75rem] font-normal',
            className,
          )}
          aria-label={triggerAriaLabel}
          onClick={() => setSheetOpen(true)}
        >
          {model?.reasoning && level && (
            <EffortIcon bars={effortBars(model.reasoning, level)} size={12} />
          )}
          {fast && model?.supportsFast && (
            <ZapIcon
              size={11}
              className="shrink-0 text-attention-ink"
              aria-label="Fast mode"
            />
          )}
          <span className="min-w-0 truncate">{triggerLabel}</span>
          {triggerRoute && (
            <>
              {' '}
              <RouteTag model={triggerModel} />
            </>
          )}
          {triggerAuthBadge && (
            <>
              {' '}
              <ModelAuthBadge
                badge={triggerAuthBadge}
                tooltip={false}
                compact
              />
            </>
          )}
          <ChevronDownIcon className="shrink-0 opacity-60" />
        </Button>
        <MobileSheet
          open={sheetOpen}
          onClose={() => setSheetOpen(false)}
          title="Model & reasoning"
          subtitle={
            model
              ? [groupOf(model), model.name, bifrostRoute(model)]
                  .filter(Boolean)
                  .join(' · ')
              : undefined
          }
        >
          {model && (activeLevels.length > 0 || mobileExtra) && (
            <div className="flex flex-col gap-3 border-b border-hairline-soft bg-surface-soft/50 px-4 py-3">
              {activeLevels.length > 0 && (
                <div className="flex flex-col gap-1.5">
                  <span className="type-caption font-medium text-muted-ink">
                    Reasoning effort
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {activeLevels.map(l => {
                      const active = activeEffort === l;

                      return (
                        <button
                          key={l}
                          type="button"
                          aria-pressed={active}
                          onClick={() => pick(modelId, model, l)}
                          className={cn(
                            'rounded-md border px-2.5 py-1 type-caption font-medium transition-colors',
                            active
                              ? 'border-ink bg-ink text-surface'
                              : 'border-hairline bg-surface text-ink hover:bg-floor-hover',
                          )}
                        >
                          {effortLabel(model, l)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {mobileExtra?.(model)}
            </div>
          )}
          <div className="flex flex-col gap-3 px-3 py-3">
            {defaultLabel !== undefined && (
              <button
                type="button"
                onClick={() => {
                  pick(null, fallback);
                  setSheetOpen(false);
                }}
                className={cn(
                  'flex items-center justify-between rounded-lg px-3 py-2.5 text-left type-small transition-colors',
                  modelId === null
                    ? 'bg-selected font-medium text-ink'
                    : 'text-ink hover:bg-floor-hover',
                )}
              >
                <span className="min-w-0 truncate">{defaultLabel}</span>
                {modelId === null && (
                  <CheckIcon size={15} className="shrink-0 text-ink" />
                )}
              </button>
            )}
            {providers.map(provider => (
              <div key={provider} className="flex flex-col gap-0.5">
                <div className="px-3 pb-1 type-caption font-medium text-muted-ink">
                  {provider}
                </div>
                {models
                  .filter(m => groupOf(m) === provider)
                  .map(m => {
                    const selected = m.id === modelId;
                    const authBadge = credentials
                      ? modelAuthBadge(m, credentials)
                      : null;

                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => {
                          pick(m.id, m);
                          if (!m.reasoning?.levels?.length) setSheetOpen(false);
                        }}
                        className={cn(
                          'flex items-center justify-between gap-2 rounded-lg px-3 py-2.5 text-left type-small transition-colors',
                          selected
                            ? 'bg-selected font-medium text-ink'
                            : 'text-ink hover:bg-floor-hover',
                        )}
                      >
                        <span className="flex min-w-0 items-center gap-1.5">
                          <span className="min-w-0 truncate">{m.name}</span>
                          <RouteTag model={m} />
                          {authBadge && (
                            <ModelAuthBadge badge={authBadge} tooltip={false} />
                          )}
                        </span>
                        {selected && (
                          <CheckIcon size={15} className="shrink-0 text-ink" />
                        )}
                      </button>
                    );
                  })}
              </div>
            ))}
            {mobileFooter && (
              <div className="border-t border-hairline-soft pt-2">
                {mobileFooter(() => setSheetOpen(false))}
              </div>
            )}
          </div>
        </MobileSheet>
      </>
    );
  }

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        setOpen(next);

        if (next) {
          setQuery('');
          setShowAll(false);
          setActive(
            Math.max(
              0,
              all.findIndex(r => r.id === modelId),
            ),
          );
        }
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  className={cn(
                    'max-w-64 px-1.5 text-[0.75rem] font-normal',
                    className,
                  )}
                  aria-label={triggerAriaLabel}
                />
              }
            />
          }
        >
          {model?.reasoning && level && (
            <EffortIcon bars={effortBars(model.reasoning, level)} size={12} />
          )}
          {fast && model?.supportsFast && (
            <ZapIcon
              size={11}
              className="shrink-0 text-attention-ink"
              aria-label="Fast mode"
            />
          )}
          <span className="min-w-0 truncate">{triggerLabel}</span>
          {triggerRoute && (
            <>
              {' '}
              <RouteTag model={triggerModel} />
            </>
          )}
          {triggerAuthBadge && (
            <>
              {' '}
              <ModelAuthBadge
                badge={triggerAuthBadge}
                tooltip={false}
                compact
              />
            </>
          )}
          <ChevronDownIcon className="opacity-60" />
        </TooltipTrigger>
        <TooltipContent>
          {triggerAuthBadge ? `Model · ${triggerAuthBadge}` : 'Model'}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        aria-label="Model and reasoning"
        align={align}
        side="top"
        sideOffset={6}
        className={cn(commandPanelClass, 'w-[34rem]')}
      >
        <div className="flex h-96 min-h-0">
          <div className="flex min-w-0 flex-1 flex-col border-r border-hairline-soft">
            <CommandSearch
              autoFocus
              placeholder="Search models…"
              value={query}
              onChange={e => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={onSearchKey}
            />
            <div
              ref={listRef}
              onMouseLeave={() => setActive(-1)}
              className="min-h-0 flex-1 overflow-y-auto p-1"
            >
              {rows.length === 0 && (
                <CommandNote>No model by that name</CommandNote>
              )}
              {groups.map((g, gi) => {
                const isFavorites = g.label === 'Favorites';
                const subGroups = isFavorites
                  ? [
                      ...new Set(
                        g.rows.map(r => (r.model ? groupOf(r.model) : '')),
                      ),
                    ].map(provider => ({
                      provider,
                      rows: g.rows.filter(
                        r => (r.model ? groupOf(r.model) : '') === provider,
                      ),
                    }))
                  : [{provider: null, rows: g.rows}];

                return (
                  <div
                    key={g.label ?? 'default'}
                    className={cn(
                      gi > 0 &&
                        groups[gi - 1]?.label === 'Favorites' &&
                        'mt-1 border-t border-hairline-soft pt-1',
                    )}
                  >
                    {g.label && (
                      <CommandLabel
                        className={
                          isFavorites ? 'pb-0.5 text-muted-ink' : undefined
                        }
                      >
                        {g.label}
                      </CommandLabel>
                    )}
                    {subGroups.map((sg, sgi) => (
                      <div key={sg.provider ?? 'rows'}>
                        {sg.provider && (
                          <CommandLabel
                            className={cn(
                              'pb-0.5 text-[11px] font-medium text-muted-soft/80',
                              sgi === 0 ? 'pt-1' : 'pt-2',
                            )}
                          >
                            {sg.provider}
                          </CommandLabel>
                        )}
                        {sg.rows.map(r => {
                          const at = rows.indexOf(r);
                          const chosen = r.id === modelId;
                          const isFav = Boolean(r.id && favMap.has(r.id));
                          const authBadge =
                            r.model && credentials
                              ? modelAuthBadge(r.model, credentials)
                              : null;

                          return (
                            <div
                              key={r.id ?? 'default'}
                              data-item={at}
                              className="group/model-row relative flex items-center"
                              onMouseMove={() => {
                                if (at !== active) setActive(at);
                              }}
                            >
                              <CommandItem
                                aria-pressed={chosen}
                                active={at === active}
                                className={cn(
                                  'min-w-0 flex-1',
                                  onToggleFavorite && r.id && 'pr-7',
                                )}
                                onClick={() => choose(r)}
                              >
                                <span className="min-w-0 truncate">
                                  {r.label}
                                </span>
                                {r.id !== null && <RouteTag model={r.model} />}
                                {authBadge && (
                                  <ModelAuthBadge badge={authBadge} />
                                )}
                                {r.model?.capabilities && (
                                  <ModelCapabilityBadges
                                    capabilities={r.model.capabilities}
                                    compact
                                  />
                                )}
                                {chosen && (
                                  <CheckIcon className="text-attention-ink!" />
                                )}
                                {r.model && (
                                  <CommandMeta className="pl-2">
                                    {isFavorites
                                      ? [
                                          r.model.reasoning &&
                                          (r.favorite?.effort ?? r.model.effort)
                                            ? capitalize(
                                                (r.favorite?.effort ??
                                                  r.model.effort)!,
                                              )
                                            : null,
                                          r.model.supportsFast &&
                                          (r.favorite?.fast ?? r.model.fast)
                                            ? 'Fast'
                                            : null,
                                          formatTokens(
                                            r.favorite?.contextLimit ??
                                              r.model.contextLimit ??
                                              r.model.contextWindow,
                                          ),
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')
                                      : formatTokens(
                                          r.model.contextLimit ??
                                            r.model.contextWindow,
                                        )}
                                  </CommandMeta>
                                )}
                              </CommandItem>
                              {onToggleFavorite && r.id && (
                                <button
                                  type="button"
                                  aria-label={
                                    isFav
                                      ? `Remove ${r.label} from favorites`
                                      : `Add ${r.label} to favorites`
                                  }
                                  title={
                                    isFav
                                      ? 'Remove from favorites'
                                      : 'Add to favorites'
                                  }
                                  onClick={e => {
                                    e.stopPropagation();
                                    onToggleFavorite(r.id!);
                                  }}
                                  className={cn(
                                    'absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm transition-opacity',
                                    isFav
                                      ? 'text-ink opacity-70 hover:opacity-100'
                                      : at === active
                                        ? 'text-muted-ink opacity-60 hover:text-ink hover:opacity-100!'
                                        : 'text-muted-ink opacity-0 group-hover/model-row:opacity-70 [@media(hover:none)]:opacity-70 hover:text-ink hover:opacity-100!',
                                  )}
                                >
                                  <StarIcon
                                    size={12}
                                    className={
                                      isFav ? 'fill-current' : undefined
                                    }
                                  />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                );
              })}
              {hasFavorites &&
                !showAll &&
                !q &&
                nonFavoriteModels.length > 0 && (
                  <div className="mt-1 border-t border-hairline-soft pt-1">
                    <button
                      type="button"
                      onClick={() => setShowAll(true)}
                      className="flex h-7.5 w-full cursor-pointer items-center justify-between rounded-(--radius-xs) px-2 text-left type-small text-muted-ink transition-colors hover:bg-floor-hover hover:text-ink"
                    >
                      <span>View all models</span>
                      <span className="type-caption tabular-nums text-muted-soft">
                        +{nonFavoriteModels.length}
                      </span>
                    </button>
                  </div>
                )}
            </div>
          </div>
          <div className="flex w-48 shrink-0 flex-col overflow-y-auto p-1">
            {model ? (
              <>
                <CommandLabel>Reasoning</CommandLabel>
                {levels.length === 0 ? (
                  <CommandNote>No reasoning setting</CommandNote>
                ) : (
                  levels.map(l => (
                    <PickerOption
                      key={l}
                      label={effortLabel(model, l)}
                      meta={l === model.effort ? 'Default' : undefined}
                      checked={level === l}
                      onClick={() => pick(modelId, model, l)}
                    />
                  ))
                )}
                {extra?.(model)}
              </>
            ) : (
              <CommandNote>Pick a model to see its settings</CommandNote>
            )}
          </div>
        </div>
        <div className="flex items-center justify-between border-t border-hairline-soft">
          <CommandFooter
            className="border-t-0 bg-transparent"
            keys={[
              ['↑↓', 'Move'],
              ['↵', 'Choose'],
              ['esc', 'Close'],
            ]}
          />
          {footer && (
            <div className="px-1 py-1">{footer(() => setOpen(false))}</div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A choice in the picker's settings pane, e.g. a reasoning level or a context window size. */
export function PickerOption({
  label,
  meta,
  checked,
  onClick,
}: {
  label: ReactNode;
  meta?: ReactNode;
  checked: boolean;
  onClick: () => void;
}) {
  return (
    <CommandItem
      aria-pressed={checked}
      onClick={onClick}
      className={cn('hover:bg-floor-hover hover:text-ink', menuCheckableClass)}
    >
      <span className="min-w-0 truncate">{label}</span>
      {meta && <CommandMeta>{meta}</CommandMeta>}
      {checked && (
        <span className={menuCheckClass}>
          <CheckIcon />
        </span>
      )}
    </CommandItem>
  );
}

/** A heading in the picker's settings pane, set off from what's above it. */
export function PickerSection({children}: {children: ReactNode}) {
  return (
    <CommandLabel className="mt-1 border-t border-hairline-soft pt-2">
      {children}
    </CommandLabel>
  );
}
