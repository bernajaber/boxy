import {MAX_CUSTOM_HEADERS} from '@n8n-werk/protocol';
import {type FormEvent, useState} from 'react';

import {Field, FieldLabel} from '@/components/field';
import {PlusIcon, TrashIcon} from '@/components/icons';
import {SettingsRow} from '@/components/settings-group';
import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';

import {
  emptyHeaderRow,
  type HeaderRow,
  initialHeaderRows,
  parseHeaderRows,
} from './custom-headers-state';

export function HeaderRowsEditor({
  rows,
  onChange,
  disabled = false,
}: {
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
  disabled?: boolean;
}) {
  const update = (id: number, patch: Partial<HeaderRow>) =>
    onChange(rows.map(r => (r.id === id ? {...r, ...patch} : r)));

  const remove = (id: number) => {
    const rest = rows.filter(r => r.id !== id);
    onChange(rest.length > 0 ? rest : [emptyHeaderRow()]);
  };

  const atLimit = rows.length >= MAX_CUSTOM_HEADERS;

  return (
    <div className="grid gap-1.5">
      {rows.map(r => (
        <div key={r.id} className="flex items-center gap-1.5">
          <Input
            value={r.key}
            onChange={e => update(r.id, {key: e.target.value})}
            placeholder="Header name"
            aria-label="Header name"
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
            className="h-8 font-mono type-small"
          />
          <Input
            value={r.value}
            onChange={e => update(r.id, {value: e.target.value})}
            placeholder="Value"
            aria-label="Header value"
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
            className="h-8 font-mono type-small"
          />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            title="Remove header"
            aria-label="Remove header"
            disabled={disabled}
            className="shrink-0 text-muted-ink hover:text-ink"
            onClick={() => remove(r.id)}
          >
            <TrashIcon size={14} />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={disabled || atLimit}
        title={atLimit ? `At most ${MAX_CUSTOM_HEADERS} headers` : undefined}
        className="w-fit justify-start px-2 type-caption text-muted-ink hover:text-ink"
        onClick={() => onChange([...rows, emptyHeaderRow()])}
      >
        <PlusIcon size={13} />
        Add header
      </Button>
    </div>
  );
}

/** Custom headers section inside AddCredentialDialog. */
export function CustomHeadersField({
  rows,
  onChange,
  disabled = false,
}: {
  rows: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
  disabled?: boolean;
}) {
  return (
    <Field>
      <div className="flex items-baseline justify-between gap-2">
        <FieldLabel className="type-small font-medium text-ink">
          Custom headers
        </FieldLabel>
        <span className="type-caption text-muted-ink">Optional</span>
      </div>
      <HeaderRowsEditor rows={rows} onChange={onChange} disabled={disabled} />
      <p className="type-caption text-muted-ink">
        Sent with every request, model discovery, and connection test. Stored
        encrypted.
      </p>
    </Field>
  );
}

/** Inline-editable custom headers row on ProviderPage. */
export function CustomHeadersRow({
  headerNames,
  loadHeaders,
  onSave,
}: {
  headerNames?: readonly string[];
  loadHeaders: () => Promise<Record<string, string>>;
  onSave: (headers: Record<string, string>) => Promise<void>;
}) {
  const [editing, setEditing] = useState(false);
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<HeaderRow[]>(() => initialHeaderRows());

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const names = headerNames ?? [];
  const summary =
    names.length === 0
      ? 'None · sent on every request and discovery call'
      : names.length === 1
        ? `${names[0]} · 1 header`
        : `${names.join(', ')} · ${names.length} headers`;

  const startEditing = async () => {
    setError(null);

    if (names.length === 0) {
      setRows(initialHeaderRows());
      setEditing(true);

      return;
    }

    setLoading(true);

    try {
      const loaded = await loadHeaders();
      setRows(initialHeaderRows(loaded));
      setEditing(true);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not load custom headers.',
      );
    } finally {
      setLoading(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = parseHeaderRows(rows);

    if (!parsed.ok) {
      setError(parsed.error);

      return;
    }

    setError(null);
    setSaving(true);

    try {
      await onSave(parsed.headers);
      setEditing(false);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : 'Could not save custom headers.',
      );
    } finally {
      setSaving(false);
    }
  };

  if (!editing) {
    return (
      <SettingsRow
        title="Custom headers"
        description={
          <>
            {names.length > 0 ? (
              <span className="font-mono type-caption">{summary}</span>
            ) : (
              summary
            )}
            {error && (
              <span role="alert" className="mt-1 block text-danger">
                {error}
              </span>
            )}
          </>
        }
      >
        <Button
          size="sm"
          variant="outline"
          disabled={loading}
          onClick={() => void startEditing()}
        >
          {loading ? 'Loading…' : names.length > 0 ? 'Edit' : 'Add'}
        </Button>
      </SettingsRow>
    );
  }

  return (
    <div className="flex flex-col gap-3 py-4 [&+&]:border-t [&+&]:border-hairline-soft">
      <div className="flex flex-col gap-0.5">
        <div className="type-small font-medium text-ink">Custom headers</div>
        <div className="type-small text-pretty text-muted-ink">
          Sent with every request, model discovery, and connection test. Stored
          encrypted.
        </div>
      </div>
      <form className="grid gap-2.5" onSubmit={submit}>
        <HeaderRowsEditor
          rows={rows}
          onChange={next => {
            setRows(next);
            if (error) setError(null);
          }}
          disabled={saving}
        />
        {error && (
          <p role="alert" className="type-caption text-danger">
            {error}
          </p>
        )}
        <div className="flex items-center justify-end gap-2 pt-1">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setError(null);
              setEditing(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" size="sm" disabled={saving}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
        </div>
      </form>
    </div>
  );
}
