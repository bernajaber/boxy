import type {AddModelInput} from '@n8n-werk/protocol/host-api/inputs';
import type {
  CatalogProviderSummary,
  CredentialSummary,
} from '@n8n-werk/protocol/host-api/types';
import {type ReactNode, useEffect, useMemo, useState} from 'react';

import {Field, FieldLabel} from '@/components/field';
import {CheckIcon} from '@/components/icons';
import {SettingsGroupHint} from '@/components/settings-group';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {DialogFooter} from '@/components/ui/dialog';
import {Input} from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {followCatalog} from '@/lib/catalog';
import {host} from '@/lib/host';
import {formatTokens, reasoningSummary} from '@/lib/model-format';
import {cn} from '@/lib/utils';

export function PredefinedTab({
  enabled,
  credentials,
  defaultCredentialId,
  error,
  onCancel,
  onSubmit,
}: {
  enabled: Set<string>;
  credentials: CredentialSummary[];
  defaultCredentialId?: string;
  /** Shown just above the actions. */
  error?: ReactNode;
  onCancel: () => void;
  onSubmit: (inputs: AddModelInput[]) => void;
}) {
  const [catalog, setCatalog] = useState<CatalogProviderSummary[] | null>(null);
  const [providerId, setProviderId] = useState('');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  /** "" connects to the provider's first matching credential, if it has one. */
  const [credentialId, setCredentialId] = useState(defaultCredentialId ?? '');

  useEffect(
    () =>
      followCatalog(() => {
        void host.getCatalog().then(c => {
          const endpoint = credentials.find(
            cred => cred.id === defaultCredentialId,
          );

          if (endpoint?.providerId === 'custom')
            c = c.filter(p => p.adapter === endpoint.adapter);
          setCatalog(c);
          setProviderId(current => {
            if (current) return current;
            const preferred = credentials.find(
              cred => cred.id === defaultCredentialId,
            );

            if (preferred) {
              const exact = c.find(p => p.id === preferred.providerId);
              if (exact) return exact.id;
              const byAdapter = c.find(p => p.adapter === preferred.adapter);
              if (byAdapter) return byAdapter.id;
            }

            return c[0]?.id || '';
          });
        });
      }),
    [credentials, defaultCredentialId],
  );

  const provider = catalog?.find(p => p.id === providerId);
  const providerCredentials = useMemo(() => {
    if (!provider) return [];

    return credentials
      .filter(
        c =>
          c.providerId === providerId ||
          (c.providerId === 'custom' && c.adapter === provider.adapter) ||
          (c.providerId === 'bifrost' &&
            (provider.adapter === 'anthropic' ||
              provider.adapter === 'openai' ||
              provider.adapter === 'openai-compatible')),
      )
      .sort((a, b) => {
        const byDefault =
          Number(b.id === defaultCredentialId) -
          Number(a.id === defaultCredentialId);

        if (byDefault !== 0) return byDefault;

        return (
          Number(b.providerId === providerId) -
          Number(a.providerId === providerId)
        );
      });
  }, [credentials, defaultCredentialId, provider, providerId]);

  const selectedCredentialId = providerCredentials.some(
    c => c.id === credentialId,
  )
    ? credentialId
    : (providerCredentials[0]?.id ?? '');

  const models = useMemo(() => {
    const q = query.trim().toLowerCase();

    return (provider?.models ?? []).filter(
      m =>
        !q ||
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q),
    );
  }, [provider, query]);

  const toggle = (key: string) =>
    setPicked(current => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);

      return next;
    });

  if (!catalog) return <p className="text-muted-ink">Loading models…</p>;

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-1.5">
          {catalog.map(p => (
            <Button
              key={p.id}
              size="sm"
              variant={p.id === providerId ? 'default' : 'outline'}
              aria-pressed={p.id === providerId}
              onClick={() => {
                setProviderId(p.id);
                setCredentialId('');
                setPicked(new Set());
              }}
            >
              {p.name}
            </Button>
          ))}
        </div>
        <Input
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder="Search models"
          spellCheck={false}
          aria-label="Search models"
          autoFocus
        />
      </div>

      <div className="flex flex-col gap-2">
        <ul className="flex max-h-[264px] flex-col overflow-y-auto rounded-(--radius-card) border border-hairline-soft">
          {models.length === 0 && (
            <li className="p-4 text-center text-muted-ink">No models match.</li>
          )}
          {models.map(m => {
            const key = `${providerId}/${m.id}`;
            const added = enabled.has(key);
            const checked = added || picked.has(key);
            const reasoning = reasoningSummary(m.reasoning);

            return (
              <li key={m.id}>
                <button
                  type="button"
                  className={cn(
                    'flex w-full cursor-pointer items-start gap-3 border-hairline-soft px-3 py-2 text-left enabled:hover:bg-floor-hover disabled:cursor-default disabled:opacity-60 [li+li>&]:border-t',
                    checked && 'enabled:bg-selected',
                  )}
                  disabled={added}
                  onClick={() => toggle(key)}
                >
                  <span
                    className={cn(
                      'mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-(--radius-xs) border-[1.5px] border-hairline text-canvas',
                      checked && 'border-ink bg-ink',
                    )}
                  >
                    {checked && <CheckIcon size={11} />}
                  </span>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex items-center gap-2 type-small font-medium text-ink">
                      {m.name}
                      {added && <Badge variant="secondary">Added</Badge>}
                    </span>
                    <span className="type-caption text-muted-ink">
                      {[
                        `${formatTokens(m.contextWindow)} context`,
                        reasoning,
                        m.cost
                          ? `$${m.cost.input} / $${m.cost.output} per 1M tokens`
                          : null,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        <SettingsGroupHint>
          Each model starts at the lowest reasoning effort that still reasons.
          You can change it any time.
        </SettingsGroupHint>
      </div>

      {providerCredentials.length > 0 ? (
        <Field>
          <FieldLabel htmlFor="catalog-credential">Credential</FieldLabel>
          <Select
            value={selectedCredentialId}
            onValueChange={value => value && setCredentialId(value)}
            items={providerCredentials.map(c => ({value: c.id, label: c.name}))}
          >
            <SelectTrigger id="catalog-credential" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {providerCredentials.map(c => (
                <SelectItem key={c.id} value={c.id}>
                  {c.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      ) : (
        <SettingsGroupHint>
          No credential for {provider?.name} yet. Add one afterwards and these
          models connect to it automatically.
        </SettingsGroupHint>
      )}

      {error}
      <DialogFooter>
        <Button variant="outline" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          disabled={picked.size === 0}
          onClick={() =>
            onSubmit(
              [...picked].map(key => ({
                kind: 'catalog',
                providerId,
                modelId: key.slice(providerId.length + 1),
                credentialId: selectedCredentialId || undefined,
              })),
            )
          }
        >
          {picked.size > 1 ? `Add ${picked.size} models` : 'Add model'}
        </Button>
      </DialogFooter>
    </div>
  );
}
