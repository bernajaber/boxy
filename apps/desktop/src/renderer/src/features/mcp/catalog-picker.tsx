import type {McpCatalogEntry, McpLocalClientInfo} from '@n8n-werk/protocol';
import {SearchIcon} from 'lucide-react';
import {useState} from 'react';

import {SpinnerIcon} from '@/components/icons';
import {ItemDetail, ItemName, ItemText} from '@/components/item-row';
import {buttonVariants} from '@/components/ui/button';
import {cn} from '@/lib/utils';

import {CommunitySectionHeader} from './community-section';
import {N8nOnlyBadge} from './n8n-only';
import {ServerTile} from './server-row';
import {isN8nOnlyClient} from './sign-in-clients';
import {useMcpCatalog} from './use-mcp-catalog';

/** A searchable list of known servers; n8n Werk's checked ones first, then the public MCP registry's. */
export function CatalogPicker({
  onPick,
  onCustom,
  disabled,
  allowCommand = true,
  localClients,
}: {
  onPick: (entry: McpCatalogEntry) => void;
  /** Leaves the list to set a server up by hand. */
  onCustom: () => void;
  disabled?: boolean;
  /** Whether command-based (local desktop) MCP servers can be added. */
  allowCommand?: boolean;
  /** Locally configured OAuth clients so Google/Slack badges reflect local overrides. */
  localClients?: readonly McpLocalClientInfo[];
}) {
  const [query, setQuery] = useState('');
  const catalog = useMcpCatalog({query: query.trim()});
  const entries = (catalog?.entries ?? []).filter(
    e => allowCommand || !e.config.command,
  );

  const curated = entries.filter(e => e.source === 'curated');
  const registry = entries.filter(e => e.source === 'registry');

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <label className="flex h-9 items-center gap-2 rounded-(--radius-control) bg-surface-card px-3 text-muted-ink focus-within:text-ink">
        <SearchIcon size={14} className="shrink-0" />
        <input
          dir="auto"
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search GitHub, Linear, Notion…"
          aria-label="Search servers"
          className="min-w-0 flex-1 bg-transparent type-small text-ink outline-none placeholder:text-muted-ink"
          spellCheck={false}
          autoFocus
        />
      </label>
      <div className="relative -mx-2">
        <div className="flex max-h-[340px] min-w-0 flex-col overflow-x-hidden overflow-y-auto pb-6">
          {curated.map(e => (
            <CatalogItem
              key={e.id}
              entry={e}
              onPick={onPick}
              disabled={disabled}
              localClients={localClients}
            />
          ))}
          {registry.length > 0 && (
            <div
              data-section="community-connections"
              className={cn(
                'flex flex-col gap-1.5 px-2',
                curated.length > 0 ? 'mt-3' : 'mt-1',
              )}
            >
              <CommunitySectionHeader count={registry.length} compact />
              <div className="flex flex-col rounded-(--radius-control) border border-hairline-soft bg-surface-card/45 p-1">
                {registry.map(e => (
                  <CatalogItem
                    key={e.id}
                    entry={e}
                    onPick={onPick}
                    disabled={disabled}
                    localClients={localClients}
                  />
                ))}
              </div>
            </div>
          )}
          {catalog?.registry === 'searching' && (
            <p className="flex items-center gap-1.5 px-2 py-2 type-caption text-muted-ink">
              <SpinnerIcon size={12} />
              Searching the MCP registry…
            </p>
          )}
          {catalog &&
            entries.length === 0 &&
            catalog.registry !== 'searching' && (
              <p className="px-2 py-3 type-small text-muted-ink">
                No known server matches “{query.trim()}”.
                {catalog.registry === 'unavailable' &&
                  " The MCP registry couldn't be reached."}
              </p>
            )}
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-linear-to-t from-surface" />
      </div>
      <button
        type="button"
        className="self-start type-caption text-muted-ink transition-colors hover:text-ink"
        onClick={onCustom}
      >
        Not listed? <span className="text-ink">Set up one yourself</span>
      </button>
    </div>
  );
}

function CatalogItem({
  entry: e,
  onPick,
  disabled,
  localClients,
}: {
  entry: McpCatalogEntry;
  onPick: (entry: McpCatalogEntry) => void;
  disabled?: boolean;
  localClients?: readonly McpLocalClientInfo[];
}) {
  return (
    <button
      type="button"
      className="group flex min-w-0 items-center gap-3 rounded-(--radius-control) px-2 py-2 text-left transition-[background-color] duration-(--duration-fast) hover:bg-floor-hover focus-visible:bg-floor-hover focus-visible:outline-none disabled:opacity-60"
      onClick={() => onPick(e)}
      disabled={disabled}
    >
      <ServerTile server={e} className="size-7" />
      <ItemText className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <ItemName>{e.name}</ItemName>
          {isN8nOnlyClient(e.client, localClients) && (
            <N8nOnlyBadge client={e.client} />
          )}
        </div>
        <ItemDetail title={e.description}>
          {e.description || e.config.url || e.config.command}
        </ItemDetail>
      </ItemText>
      <span className="flex shrink-0 items-center gap-1.5 type-caption text-muted-ink group-hover:hidden group-focus-visible:hidden [@media(hover:none)]:hidden">
        {e.config.command
          ? 'Runs locally'
          : e.auth === 'secret'
            ? 'Key'
            : e.auth === 'oauth'
              ? 'Sign in'
              : null}
      </span>
      <span
        className={cn(
          buttonVariants({size: 'xs'}),
          'hidden group-hover:inline-flex group-focus-visible:inline-flex [@media(hover:none)]:inline-flex',
        )}
      >
        {e.auth === 'secret' ? 'Add key' : 'Connect'}
      </span>
    </button>
  );
}
