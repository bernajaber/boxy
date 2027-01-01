import type {
  TodoSourceId,
  TodoSourceStatus,
  TodoSourceUpdateInput,
} from '@n8n-werk/protocol/host-api/todos';
import {useState} from 'react';

import {SourceIcon} from '@/components/source-icons';
import {Button} from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {Switch} from '@/components/ui/switch';
import {useMcpView} from '@/features/mcp';

function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-1.5">
      <div className="min-w-0">
        <div className="text-[12px] font-medium text-ink">{label}</div>
        {hint && <div className="text-[11px] text-muted-soft">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Segmented({
  options,
  value,
  onChange,
}: {
  options: Array<{value: string; label: string}>;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <div className="inline-flex rounded-md border border-hairline bg-surface p-0.5">
      {options.map(opt => {
        const active = opt.value === value;

        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => onChange(opt.value)}
            className={`rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
              active
                ? 'bg-surface-card text-ink shadow-xs'
                : 'text-muted-ink hover:text-ink'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function TogglePill({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <Switch checked={checked} disabled={disabled} onCheckedChange={onChange} />
  );
}

function sourceSubtitle(src: TodoSourceStatus): string {
  switch (src.id) {
    case 'local':
      return 'Stored locally in Boxy. Always available.';
    case 'todoist':
      return 'Two-way sync for tasks, due dates, and completion.';
    case 'reminders':
      return 'Syncs lists from Apple Reminders on this Mac.';
    case 'linear':
      return 'Brings your assigned issues into Tasks with workflow status.';
    case 'plain':
      return 'Brings support threads into Tasks and links them beside Linear.';
    case 'github':
      return 'Pulls open issues and PR reviews into your list.';
    case 'notion':
      return 'Shows database tasks assigned to you, with their status.';
    case 'gmail':
      return 'Triage starred threads and save reply drafts from Boxy.';
  }
}

function NotionScopeSettings({
  scope,
  onSave,
}: {
  scope: string | undefined;
  onSave: (scope: string) => void;
}) {
  const isCustomSaved = Boolean(scope && scope !== 'assigned-to-me');
  const [mode, setMode] = useState<'assigned-to-me' | 'custom'>(
    isCustomSaved ? 'custom' : 'assigned-to-me',
  );

  const [draft, setDraft] = useState(isCustomSaved ? (scope ?? '') : '');

  const commitDraft = () => {
    const trimmed = draft.trim();

    if (!trimmed) {
      setMode('assigned-to-me');
      if (isCustomSaved) onSave('assigned-to-me');

      return;
    }

    if (trimmed !== scope) onSave(trimmed);
  };

  return (
    <>
      <SettingRow
        label="Tasks to include"
        hint="Pull assigned database rows or target a specific database"
      >
        <Segmented
          value={mode}
          options={[
            {value: 'assigned-to-me', label: 'Assigned to me'},
            {value: 'custom', label: 'URL or search'},
          ]}
          onChange={next => {
            if (next === 'assigned-to-me') {
              setMode('assigned-to-me');
              setDraft('');
              if (isCustomSaved) onSave('assigned-to-me');
            } else {
              setMode('custom');
            }
          }}
        />
      </SettingRow>
      {mode === 'custom' && (
        <SettingRow
          label="Database URL or keywords"
          hint="Paste a Notion database or view URL, or search pages"
        >
          <input
            dir="auto"
            type="text"
            value={draft}
            placeholder="https://notion.so/… or keywords"
            onChange={e => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.currentTarget.blur();
              }
            }}
            className="w-52 rounded-md border border-hairline bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-cta"
          />
        </SettingRow>
      )}
    </>
  );
}

function statusPill(src: TodoSourceStatus): {
  label: string;
  tone: string;
} {
  switch (src.connectionState) {
    case 'built-in':
      return {label: 'Built-in', tone: 'text-muted-ink bg-surface'};
    case 'connected':
      return {label: 'Connected', tone: 'bg-success-soft text-success-ink'};
    case 'needs-auth':
      return {label: 'Needs sign-in', tone: 'text-warning-ink bg-warning-soft'};
    case 'error':
      return {label: 'Sync error', tone: 'bg-error-soft text-error-ink'};
    case 'unavailable':
      return {label: 'Mac only', tone: 'text-muted-soft bg-surface'};
    default:
      return {label: 'Not connected', tone: 'text-muted-soft bg-surface'};
  }
}

export function SourcesDialog({
  open,
  onOpenChange,
  sources,
  onUpdateSource,
  onSync,
  onOpenMcpSettings,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sources: TodoSourceStatus[];
  onUpdateSource: (input: TodoSourceUpdateInput) => Promise<TodoSourceStatus>;
  onSync: (source?: TodoSourceId) => Promise<void>;
  onOpenMcpSettings: () => void;
}) {
  const [expanded, setExpanded] = useState<TodoSourceId | null>(null);
  const {run: runMcp} = useMcpView();

  const handleSignIn = (serverName: string) => {
    void runMcp({type: 'mcp.signIn', name: serverName});
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[580px]">
        <DialogHeader>
          <DialogTitle>Task sources</DialogTitle>
          <DialogDescription>
            Choose which apps appear in Tasks and how Boxy syncs with them.
          </DialogDescription>
        </DialogHeader>

        <div className="flex max-h-[60vh] flex-col divide-y divide-hairline overflow-y-auto rounded-lg border border-hairline bg-surface-card">
          {sources.map(src => {
            const pill = statusPill(src);
            const isOpen = expanded === src.id;
            const isLocal = src.id === 'local';
            const canConfigure =
              src.connected || src.connectionState === 'error';

            const canToggle = !isLocal && src.connectionState !== 'unavailable';

            return (
              <div key={src.id} className="px-3.5 py-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex min-w-0 items-center gap-2.5">
                    <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-hairline bg-surface text-ink">
                      <SourceIcon source={src.id} size={15} />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-ink">
                          {src.label}
                        </span>
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] font-medium ${pill.tone}`}
                        >
                          {pill.label}
                        </span>
                      </div>
                      <div className="truncate text-[11px] text-muted-ink">
                        {sourceSubtitle(src)}
                      </div>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {src.connectionState === 'needs-auth' && src.mcpServer && (
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => handleSignIn(src.mcpServer!)}
                      >
                        Sign in
                      </Button>
                    )}

                    {src.connectionState === 'disconnected' &&
                      src.mcpServer && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            onOpenChange(false);
                            onOpenMcpSettings();
                          }}
                        >
                          Connect
                        </Button>
                      )}

                    {!isLocal && canConfigure && (
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setExpanded(isOpen ? null : src.id)}
                      >
                        {isOpen ? 'Hide' : 'Options'}
                      </Button>
                    )}

                    {canToggle && (canConfigure || src.id === 'reminders') && (
                      <TogglePill
                        checked={src.config.enabled}
                        onChange={next =>
                          void onUpdateSource({id: src.id, enabled: next})
                        }
                      />
                    )}
                  </div>
                </div>

                {src.error && (
                  <div
                    role="status"
                    className={`mt-2 rounded-md px-2.5 py-1.5 text-[11px] leading-relaxed ${
                      src.connectionState === 'connected'
                        ? 'bg-warning-soft text-warning-ink'
                        : 'bg-error-soft text-error-ink'
                    }`}
                  >
                    {src.error}
                  </div>
                )}

                {isOpen && !isLocal && (
                  <div className="mt-3 space-y-1 border-t border-hairline/70 pt-2.5">
                    {src.id === 'linear' && (
                      <>
                        <SettingRow
                          label="Issues to include"
                          hint="Which issues Boxy pulls into Tasks"
                        >
                          <Segmented
                            value={src.config.scope ?? 'assigned-to-me'}
                            options={[
                              {
                                value: 'assigned-to-me',
                                label: 'Assigned to me',
                              },
                              {value: 'all', label: 'All team issues'},
                            ]}
                            onChange={scope =>
                              void onUpdateSource({id: 'linear', scope})
                            }
                          />
                        </SettingRow>
                        <SettingRow
                          label="Comments"
                          hint="Team updates always preview before posting"
                        >
                          <span className="text-[11px] text-muted-ink">
                            Draft before posting
                          </span>
                        </SettingRow>
                      </>
                    )}

                    {src.id === 'todoist' && (
                      <>
                        <SettingRow
                          label="Tasks to include"
                          hint="Sync all tasks or a specific filter"
                        >
                          <Segmented
                            value={src.config.scope ?? 'all'}
                            options={[
                              {value: 'all', label: 'All tasks'},
                              {value: 'today', label: 'Today'},
                            ]}
                            onChange={scope =>
                              void onUpdateSource({id: 'todoist', scope})
                            }
                          />
                        </SettingRow>
                        <SettingRow
                          label="Thread summaries"
                          hint="How Boxy posts progress back to Todoist"
                        >
                          <Segmented
                            value={src.config.commentMode ?? 'manual'}
                            options={[
                              {value: 'manual', label: 'Ask first'},
                              {value: 'auto', label: 'Post automatically'},
                            ]}
                            onChange={commentMode =>
                              void onUpdateSource({
                                id: 'todoist',
                                commentMode: commentMode as 'manual' | 'auto',
                              })
                            }
                          />
                        </SettingRow>
                      </>
                    )}

                    {src.id === 'plain' && (
                      <>
                        <SettingRow
                          label="Threads to include"
                          hint="Which Plain threads Boxy pulls into Tasks"
                        >
                          <Segmented
                            value={src.config.scope ?? 'all'}
                            options={[
                              {
                                value: 'assigned-to-me',
                                label: 'Assigned to me',
                              },
                              {value: 'all', label: 'All threads'},
                            ]}
                            onChange={scope =>
                              void onUpdateSource({id: 'plain', scope})
                            }
                          />
                        </SettingRow>
                        <SettingRow
                          label="Notes"
                          hint="Internal notes always preview before posting"
                        >
                          <span className="text-[11px] text-muted-ink">
                            Draft before posting
                          </span>
                        </SettingRow>
                      </>
                    )}

                    {src.id === 'github' && (
                      <SettingRow
                        label="Items to include"
                        hint="Pull requests and issues shown in Tasks"
                      >
                        <Segmented
                          value={src.config.scope ?? 'review-and-assigned'}
                          options={[
                            {
                              value: 'review-and-assigned',
                              label: 'Reviews & assigned',
                            },
                            {value: 'assigned-to-me', label: 'Assigned only'},
                          ]}
                          onChange={scope =>
                            void onUpdateSource({id: 'github', scope})
                          }
                        />
                      </SettingRow>
                    )}

                    {src.id === 'notion' && (
                      <NotionScopeSettings
                        key={src.config.scope ?? 'assigned-to-me'}
                        scope={src.config.scope}
                        onSave={scope =>
                          void onUpdateSource({id: 'notion', scope})
                        }
                      />
                    )}

                    {src.id === 'gmail' && (
                      <SettingRow
                        label="Threads to include"
                        hint="Gmail search query used for triage"
                      >
                        <Segmented
                          value={src.config.scope ?? 'is:starred'}
                          options={[
                            {value: 'is:starred', label: 'Starred'},
                            {value: 'label:todo', label: 'Label: todo'},
                          ]}
                          onChange={scope =>
                            void onUpdateSource({id: 'gmail', scope})
                          }
                        />
                      </SettingRow>
                    )}

                    {src.id === 'reminders' && (
                      <SettingRow
                        label="List name"
                        hint="Leave blank to include all lists"
                      >
                        <input
                          dir="auto"
                          type="text"
                          defaultValue={src.config.defaultList ?? ''}
                          placeholder="All lists"
                          onBlur={e =>
                            void onUpdateSource({
                              id: 'reminders',
                              defaultList: e.target.value.trim() || null,
                            })
                          }
                          className="w-40 rounded-md border border-hairline bg-surface px-2 py-1 text-[11px] text-ink outline-none focus:border-cta"
                        />
                      </SettingRow>
                    )}

                    <div className="flex justify-end pt-1">
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => void onSync(src.id)}
                      >
                        Sync now
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <DialogFooter>
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              onOpenChange(false);
              onOpenMcpSettings();
            }}
          >
            MCP settings
          </Button>
          <Button size="sm" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
