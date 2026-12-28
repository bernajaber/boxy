import type {DevDataState} from '@n8n-werk/protocol/host-api/types';
import {
  CheckIcon,
  CopyIcon,
  DatabaseIcon,
  FlaskConicalIcon,
  FolderOpenIcon,
  LoaderCircleIcon,
  SparklesIcon,
  Trash2Icon,
} from 'lucide-react';

import {type Branding, setBranding, useBranding} from '@/lib/branding';
import {local as localApi} from '@/lib/host';
import {getThemePreference, setThemePreference} from '@/lib/theme';

type Appearance = 'light' | 'dark' | 'system';
const APPEARANCES: {id: Appearance; label: string}[] = [
  {id: 'light', label: 'Light'},
  {id: 'dark', label: 'Dark'},
  {id: 'system', label: 'Follow system'},
];

const BRANDINGS: {id: Branding; label: string}[] = [
  {id: 'default', label: 'Default (Boxy)'},
  {id: 'share', label: 'Share (Roku)'},
];

import {useState} from 'react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

function threads(n: number): string {
  return n === 1 ? '1 thread' : `${n} threads`;
}

/**
 * The dev button (a flask), which in the dev build switches the app's data folder: dev's own, a fresh one (factory
 * settings), one saved earlier, or, for this session only, the stable app's while it's closed. Switching reloads the
 * window.
 */
export function DevDataMenu() {
  const local = localApi();
  const [state, setState] = useState<DevDataState | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Appearance>(getThemePreference);
  const branding = useBranding();

  const pickAppearance = (next: Appearance) => {
    // The app's own theme preference wins over the system hint, so set both.
    setThemePreference(next);
    setMode(next);
    void local?.devAppearance(next);
  };

  const use = async (id: string | null) => {
    setBusy(true);

    try {
      await local?.devDataUse(id);
    } catch (e) {
      setBusy(false);
      alert(e instanceof Error ? e.message : String(e));
    }
  };

  // The dev tools run on the host's machine, so a remote host has none.
  if (!local) return null;

  return (
    <DropdownMenu
      onOpenChange={open => open && void local.devData().then(setState)}
    >
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            title={
              state?.path ??
              'Development build (pnpm desktop): click to switch databases'
            }
            aria-label={busy ? 'Switching database' : 'Development build'}
            className="mr-1.5 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-ink text-surface [-webkit-app-region:no-drag] hover:bg-ink/85 disabled:opacity-60"
            disabled={busy}
          />
        }
      >
        {busy ? (
          <LoaderCircleIcon size={12} className="animate-spin" />
        ) : (
          <FlaskConicalIcon size={12} />
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={6}
        className="max-w-80 min-w-64"
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>Data in use</DropdownMenuLabel>
          <DropdownMenuItem
            onClick={() =>
              (state?.active !== null || state.onStable) && void use(null)
            }
          >
            <span
              className={
                state?.active === null && !state.onStable ? '' : 'invisible'
              }
            >
              <CheckIcon size={13} />
            </span>
            Dev's own data
          </DropdownMenuItem>
          <DropdownMenuItem
            title={state?.stablePath}
            onClick={() => {
              if (state?.onStable) return;
              if (
                confirm(
                  "Use the stable app's data in dev? Quit the stable app first. Dev works on its threads, memory and worktrees directly until it quits or you switch away.",
                )
              )
                void use('stable');
            }}
          >
            <span className={state?.onStable ? '' : 'invisible'}>
              <CheckIcon size={13} />
            </span>
            Stable app's data (this session)
          </DropdownMenuItem>
        </DropdownMenuGroup>
        {state && state.profiles.length > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Saved databases</DropdownMenuLabel>
              {state.profiles.map(p => (
                <DropdownMenuItem
                  key={p.id}
                  className="group"
                  onClick={() =>
                    (p.id !== state.active || state.onStable) && void use(p.id)
                  }
                >
                  <span
                    className={
                      p.id === state.active && !state.onStable
                        ? ''
                        : 'invisible'
                    }
                  >
                    <CheckIcon size={13} />
                  </span>
                  <span className="min-w-0 flex-1 truncate">{p.name}</span>
                  <span className="text-muted-soft group-hover:hidden">
                    {threads(p.threads)}
                  </span>
                  {
                    <button
                      type="button"
                      title="Delete this database"
                      className="hidden cursor-pointer text-muted-soft group-hover:block hover:text-ink"
                      onClick={e => {
                        e.stopPropagation();

                        const inUse = p.id === state.active && !state.onStable;

                        if (
                          confirm(
                            inUse
                              ? `Delete "${p.name}" (${threads(p.threads)})? It's in use, so the app switches to dev's own data first. This can't be undone.`
                              : `Delete "${p.name}" (${threads(p.threads)})? This can't be undone.`,
                          )
                        ) {
                          if (inUse) setBusy(true);
                          void local
                            .devDataDelete(p.id)
                            .then(setState)
                            .catch((err: unknown) => {
                              setBusy(false);
                              alert(
                                err instanceof Error
                                  ? err.message
                                  : String(err),
                              );
                            });
                        }
                      }}
                    >
                      <Trash2Icon size={13} />
                    </button>
                  }
                </DropdownMenuItem>
              ))}
            </DropdownMenuGroup>
          </>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Appearance</DropdownMenuLabel>
          {APPEARANCES.map(a => (
            <DropdownMenuItem
              key={a.id}
              closeOnClick={false}
              onClick={() => pickAppearance(a.id)}
            >
              <span className={mode === a.id ? '' : 'invisible'}>
                <CheckIcon size={13} />
              </span>
              {a.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>Branding</DropdownMenuLabel>
          {BRANDINGS.map(b => (
            <DropdownMenuItem
              key={b.id}
              closeOnClick={false}
              onClick={() => setBranding(b.id)}
            >
              <span className={branding === b.id ? '' : 'invisible'}>
                <CheckIcon size={13} />
              </span>
              {b.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          title={
            state?.stablePath
              ? `Copy ${state.stablePath} into a new dev profile (safe while stable is running)`
              : undefined
          }
          onClick={() => void use('clone-stable')}
        >
          <CopyIcon size={13} />
          Clone from stable app
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void use('fresh')}>
          <SparklesIcon size={13} />
          Start fresh (factory settings)
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void local.devDataReveal()}>
          <FolderOpenIcon size={13} />
          Reveal data folder
        </DropdownMenuItem>
        {state && (
          // A plain div: Base UI's group label throws outside a group.
          <div className="flex items-center gap-1.5 px-2 py-1 type-caption text-muted-ink">
            <DatabaseIcon size={11} className="shrink-0" />
            <span className="truncate" title={state.path}>
              {state.path}
            </span>
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
