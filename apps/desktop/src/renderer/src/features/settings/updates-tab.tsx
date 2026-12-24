import type {ReleaseInfo, UpdateState} from '@n8n-werk/protocol/host-api/ipc';
import {ChevronRightIcon} from 'lucide-react';
import {useEffect, useState} from 'react';

import {Markdown} from '@/components/markdown';
import {
  SettingsCard,
  SettingsHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/settings-group';
import {Badge} from '@/components/ui/badge';
import {Button} from '@/components/ui/button';
import {local as localApi} from '@/lib/host';
import {cn} from '@/lib/utils';

/** The app's update state, kept current by main's pushes; null where the host can't update (the web client). */
function useUpdateState(): UpdateState | null {
  const local = localApi();
  const [state, setState] = useState<UpdateState | null>(null);

  useEffect(() => {
    if (!local) return;
    void local.updateState().then(setState);

    return local.onUpdateChanged(setState);
  }, [local]);

  return state;
}

function describe(s: UpdateState): string {
  switch (s.status) {
    case 'disabled':
      return s.disabledReason === 'not-in-applications'
        ? 'Move Boxy to Applications to enable automatic updates.'
        : 'The dev build doesn’t update itself.';
    case 'checking':
      return 'Checking for updates…';
    case 'latest':
      return 'You’re on the latest version.';
    case 'downloading':
      return `Downloading ${s.next ?? 'update'}… ${s.percent ?? 0}%`;
    case 'ready':
      return `Version ${s.next} is ready. It installs when you restart.`;
    case 'installing':
      return `Installing ${s.next ?? 'the update'}… the app will reopen.`;
    case 'error':
      return `Couldn’t check for updates: ${s.error ?? 'unknown error'}`;
    default:
      return 'Updates download automatically and install when you restart.';
  }
}

/** Compares `1.2.3`-style versions: negative when a is older than b. */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);

  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }

  return 0;
}

/** The badge beside a release: the one installed, or a newer one and where its download stands. */
function releaseBadge(r: ReleaseInfo, s: UpdateState) {
  if (r.version === s.version)
    return <Badge variant="secondary">Current</Badge>;
  if (compareVersions(r.version, s.version) <= 0) return null;
  if (r.version === s.next && s.status === 'ready')
    return <Badge variant="success">Ready to install</Badge>;
  if (r.version === s.next && s.status === 'downloading')
    return <Badge variant="success">Downloading</Badge>;

  return <Badge variant="success">New</Badge>;
}

function ReleaseRow({
  release,
  state,
}: {
  release: ReleaseInfo;
  state: UpdateState;
}) {
  // The update waiting to install opens on its notes: they're what the user came to read.
  const isReady = state.status === 'ready' && release.version === state.next;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? isReady;

  return (
    <div className="flex flex-col [&+&]:border-t [&+&]:border-hairline-soft">
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2.5 py-3.5 text-left"
        aria-expanded={open}
        onClick={() => setToggled(!open)}
      >
        <ChevronRightIcon
          size={12}
          className={cn(
            'shrink-0 text-muted-ink transition-transform duration-(--duration-fast)',
            open && 'rotate-90',
          )}
        />
        <span className="type-small font-medium text-ink">
          Version {release.version}
        </span>
        {releaseBadge(release, state)}
      </button>

      {open && (
        <div className="pb-4 pl-[22px] type-small text-body-strong">
          {release.notes ? (
            <Markdown text={release.notes} />
          ) : (
            <p className="text-muted-ink">No release notes.</p>
          )}
        </div>
      )}
    </div>
  );
}

export function UpdatesTab({blurb}: {blurb: string}) {
  const local = localApi();
  const state = useUpdateState();
  const [checking, setChecking] = useState(() => Boolean(local));

  const checkForUpdates = () => {
    if (!local || checking) return;
    setChecking(true);
    void local.updateCheck().finally(() => setChecking(false));
  };

  // Opening Settings > Updates checks right away so a newly published release doesn't wait for the 30-minute timer.
  useEffect(() => {
    if (!local) return;
    let cancelled = false;
    void local.updateCheck().finally(() => {
      if (!cancelled) setChecking(false);
    });

    return () => {
      cancelled = true;
    };
  }, [local]);

  const checkDisabled =
    !state ||
    checking ||
    ['disabled', 'checking', 'downloading', 'installing'].includes(
      state.status,
    );

  return (
    <>
      <SettingsHeader title="Updates" description={blurb} />
      <SettingsSection
        title="This version"
        hint="Updates download on their own and install when you restart."
      >
        <SettingsCard>
          <SettingsRow
            title={state ? `Version ${state.version}` : 'Updates'}
            description={
              state ? describe(state) : 'Only the desktop app updates itself.'
            }
          >
            <Button
              variant="outline"
              disabled={checkDisabled}
              onClick={checkForUpdates}
            >
              {checking || state?.status === 'checking'
                ? 'Checking…'
                : 'Check for updates'}
            </Button>
            {state?.status === 'ready' && (
              <Button onClick={() => void local?.updateInstall()}>
                Restart to update
              </Button>
            )}
          </SettingsRow>
        </SettingsCard>
      </SettingsSection>

      {state?.releases && state.releases.length > 0 && (
        <SettingsSection
          title="Recent releases"
          hint="What changed in recent versions."
        >
          <SettingsCard>
            {state.releases.map(r => (
              <ReleaseRow key={r.version} release={r} state={state} />
            ))}
          </SettingsCard>
        </SettingsSection>
      )}
    </>
  );
}
