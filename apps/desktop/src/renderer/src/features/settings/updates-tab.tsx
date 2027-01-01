import type {
  ReleaseInfo,
  RunningWork,
  UpdateInstallSource,
  UpdateState,
} from '@n8n-werk/protocol/host-api/ipc';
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
import {SplitMenu} from '@/components/ui/split-menu';
import {local as localApi} from '@/lib/host';
import {restartOffer, restartProgress} from '@/lib/restart-copy';
import {watchRunningWork} from '@/lib/running-work';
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

/** What a restart would cut short, kept current while `on`. */
function useRunningWork(on: boolean): RunningWork | null {
  const local = localApi();
  const [work, setWork] = useState<RunningWork | null>(null);

  useEffect(
    () => (local && on ? watchRunningWork(local, setWork) : undefined),
    [local, on],
  );

  return work;
}

function describe(s: UpdateState, work: RunningWork | null): string {
  if (s.restart && s.status === 'ready') {
    const {title, detail} = restartProgress(s.restart);

    return `Version ${s.next} is ready. ${title}.${detail ? ` ${detail}` : ''}`;
  }

  switch (s.status) {
    case 'disabled':
      if (s.disabledReason === 'not-in-applications')
        return 'Move Boxy to Applications to enable automatic updates.';
      if (s.disabledReason === 'local-build')
        return 'Local ad-hoc builds don’t check for automatic updates.';

      return 'The dev build doesn’t update itself.';
    case 'checking':
      return 'Checking for updates…';
    case 'latest':
      return 'You’re on the latest version.';
    case 'downloading':
      return `Downloading ${s.next ?? 'update'}… ${s.percent ?? 0}%`;
    case 'ready':
      return `Version ${s.next} is ready. ${restartOffer(work).summary}`;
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

export function UpdatesTab({
  blurb,
  source = 'settings',
}: {
  blurb: string;
  source?: UpdateInstallSource;
}) {
  const local = localApi();
  const state = useUpdateState();
  const offered = state?.status === 'ready' && !state.restart;
  const work = useRunningWork(offered);
  const {canWait, nowDetail} = restartOffer(offered ? work : null);
  const isLocalBuild =
    state?.status === 'disabled' && state.disabledReason === 'local-build';

  const [checking, setChecking] = useState(
    () => Boolean(local) && !isLocalBuild,
  );

  const checkForUpdates = () => {
    if (!local || checking || isLocalBuild) return;
    setChecking(true);
    void local.updateCheck().finally(() => setChecking(false));
  };

  // Opening Settings > Updates checks right away so a newly published release doesn't wait for the 30-minute timer.
  useEffect(() => {
    if (!local || isLocalBuild) return;

    let cancelled = false;
    void local.updateCheck().finally(() => {
      if (!cancelled) setChecking(false);
    });

    return () => {
      cancelled = true;
    };
  }, [local, isLocalBuild]);

  const checkDisabled =
    !state ||
    checking ||
    ['disabled', 'checking', 'downloading', 'installing'].includes(
      state.status,
    );

  return (
    <>
      <SettingsHeader
        title="Updates"
        description={
          isLocalBuild
            ? 'This local ad-hoc build is updated manually by rebuilding from source.'
            : blurb
        }
      />
      <SettingsSection
        title="This version"
        hint={
          isLocalBuild
            ? 'Rebuild from source to update this local ad-hoc bundle.'
            : 'Updates download on their own and install when you restart.'
        }
      >
        <SettingsCard>
          <SettingsRow
            title={state ? `Version ${state.version}` : 'Updates'}
            description={
              state
                ? describe(state, work)
                : 'Only the desktop app updates itself.'
            }
          >
            {!isLocalBuild && !state?.restart && !canWait && (
              <Button
                variant="outline"
                disabled={checkDisabled}
                onClick={checkForUpdates}
              >
                {checking || state?.status === 'checking'
                  ? 'Checking…'
                  : 'Check for updates'}
              </Button>
            )}
            {state?.restart && (
              <Button
                variant="outline"
                onClick={() => void local?.updateCancelRestart()}
              >
                Cancel restart
              </Button>
            )}
            {state?.status === 'ready' && (
              <div className="flex">
                <Button
                  className={cn(canWait && 'rounded-r-none')}
                  onClick={() =>
                    void (state.restart
                      ? local?.updateInstall('now', source)
                      : local?.updateInstall('idle', source))
                  }
                >
                  {state.restart
                    ? 'Restart now'
                    : canWait
                      ? 'Restart when done'
                      : 'Restart to update'}
                </Button>
                {canWait && (
                  <SplitMenu
                    align="end"
                    items={[
                      {
                        label: 'Restart now',
                        detail: nowDetail,
                        onClick: () => void local?.updateInstall('now', source),
                      },
                    ]}
                    trigger={
                      <Button className="group/split-trigger relative w-7 rounded-l-none px-0 before:pointer-events-none before:absolute before:inset-y-1.5 before:left-0 before:w-px before:bg-surface/20 data-popup-open:bg-ink/90" />
                    }
                  />
                )}
              </div>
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
