import type {
  ModPromptRequest,
  ModPromptResponseInput,
} from '@n8n-werk/protocol/host-api/mods';
import {useMemo, useState} from 'react';

import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {cn} from '@/lib/utils';

/** Native dialog for interactive mod prompts (`ctx.ui.confirm`, `ctx.ui.pick`, `ctx.ui.prompt`). */
export function ModPromptDialog({
  request,
  onRespond,
}: {
  request: ModPromptRequest | null;
  onRespond: (response: ModPromptResponseInput) => void;
}) {
  const [textState, setTextState] = useState<{
    requestId: string;
    value: string;
  } | null>(null);

  const [filterState, setFilterState] = useState<{
    requestId: string;
    query: string;
  } | null>(null);

  const textValue =
    request?.kind === 'prompt'
      ? textState?.requestId === request.requestId
        ? textState.value
        : (request.defaultValue ?? '')
      : '';

  const filterQuery =
    request?.kind === 'pick' && filterState?.requestId === request.requestId
      ? filterState.query
      : '';

  const filteredOptions = useMemo(() => {
    if (!request || request.kind !== 'pick') return [];
    const q = filterQuery.trim().toLowerCase();
    if (!q) return request.options;

    return request.options.filter(
      opt =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        opt.description?.toLowerCase().includes(q),
    );
  }, [request, filterQuery]);

  if (!request) return null;

  const cancel = () =>
    onRespond({requestId: request.requestId, cancelled: true});

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) cancel();
      }}
    >
      <DialogContent
        className="sm:max-w-[440px] gap-4"
        data-mod-prompt-kind={request.kind}
      >
        <DialogHeader>
          <p className="type-caption text-muted-ink">{request.modName}</p>
          <DialogTitle>{request.title}</DialogTitle>
          {request.message && (
            <DialogDescription className="text-pretty break-words">
              {request.message}
            </DialogDescription>
          )}
        </DialogHeader>

        {request.kind === 'prompt' && (
          <form
            onSubmit={e => {
              e.preventDefault();
              onRespond({
                requestId: request.requestId,
                cancelled: false,
                value: textValue,
              });
            }}
            className="flex flex-col gap-3"
          >
            <Input
              autoFocus
              value={textValue}
              onChange={e =>
                setTextState({
                  requestId: request.requestId,
                  value: e.target.value,
                })
              }
              placeholder={request.placeholder ?? 'Enter value…'}
              aria-label={request.title}
            />
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" onClick={cancel}>
                Cancel
              </Button>
              <Button type="submit" size="sm">
                {request.confirmLabel ?? 'Submit'}
              </Button>
            </DialogFooter>
          </form>
        )}

        {request.kind === 'pick' && (
          <div className="flex flex-col gap-2.5">
            {(request.options.length > 6 || request.placeholder) && (
              <Input
                autoFocus
                value={filterQuery}
                onChange={e =>
                  setFilterState({
                    requestId: request.requestId,
                    query: e.target.value,
                  })
                }
                placeholder={request.placeholder ?? 'Filter options…'}
                aria-label="Filter options"
                className="h-8 type-caption"
              />
            )}
            <div
              role="listbox"
              aria-label={request.title}
              className="flex max-h-64 flex-col gap-1 overflow-y-auto"
            >
              {filteredOptions.length === 0 ? (
                <p className="py-4 text-center type-caption text-muted-ink">
                  No matching options
                </p>
              ) : (
                filteredOptions.map(opt => (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={false}
                    data-mod-pick-value={opt.value}
                    onClick={() =>
                      onRespond({
                        requestId: request.requestId,
                        cancelled: false,
                        value: opt.value,
                      })
                    }
                    className={cn(
                      'flex w-full cursor-pointer flex-col items-start rounded-(--radius-control) border border-transparent px-3 py-2 text-left transition-colors',
                      'hover:border-hairline-soft hover:bg-floor-hover focus-visible:border-hairline focus-visible:bg-floor-hover focus-visible:outline-none',
                    )}
                  >
                    <span className="type-small font-medium text-ink">
                      {opt.label}
                    </span>
                    {opt.description && (
                      <span className="mt-0.5 type-caption text-muted-ink">
                        {opt.description}
                      </span>
                    )}
                  </button>
                ))
              )}
            </div>
            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" onClick={cancel}>
                Cancel
              </Button>
            </DialogFooter>
          </div>
        )}

        {request.kind === 'confirm' && (
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={cancel}>
              {request.cancelLabel ?? 'Cancel'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant={request.destructive ? 'ghost' : 'default'}
              className={
                request.destructive
                  ? 'bg-error-soft text-error-ink hover:bg-error-soft/80 hover:text-error-ink'
                  : undefined
              }
              onClick={() =>
                onRespond({
                  requestId: request.requestId,
                  cancelled: false,
                  value: true,
                })
              }
            >
              {request.confirmLabel ?? 'Confirm'}
            </Button>
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
