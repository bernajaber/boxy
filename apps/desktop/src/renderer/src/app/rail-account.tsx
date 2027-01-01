import {
  Loader2Icon,
  LogOutIcon,
  SlidersHorizontalIcon,
  UserIcon,
} from 'lucide-react';
import {useState} from 'react';

import {
  AccountErrorBanner,
  SyncProgressBar,
} from '@/components/account-sync-status';
import {GoogleMark} from '@/components/google-mark';
import {Button} from '@/components/ui/button';
import {menuItemClass, menuSeparatorClass} from '@/components/ui/menu-styles';
import {Popover, PopoverContent, PopoverTrigger} from '@/components/ui/popover';
import {Tooltip, TooltipContent, TooltipTrigger} from '@/components/ui/tooltip';
import {useFeatureFlag} from '@/features/feature-flags';
import {
  accountInitial,
  formatAccountError,
  setAccountStatus,
  useAccountStatus,
} from '@/lib/account';
import {local} from '@/lib/host';
import {telemetry} from '@/lib/telemetry';
import {cn} from '@/lib/utils';

/**
 * Quiet account button at the foot of the rail, below Settings: hidden when Cloud mode is off and the user is
 * signed out, or on web. Opens a popover with Google sign-in (signed out) or account info + background sync status + sign-out (signed in).
 */
export function RailAccountButton({
  onOpenAccountSettings,
}: {
  onOpenAccountSettings: () => void;
}) {
  const cloudMode = useFeatureFlag('cloud');
  const status = useAccountStatus();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [localError, setLocalError] = useState<{
    signedIn: boolean;
    message: string;
  } | null>(null);

  if (!local() || !status) return null;
  if (!cloudMode && !status.signedIn) return null;

  const signedIn = status.signedIn;
  const working = busy || Boolean(status.busy);
  const shownError =
    (localError?.signedIn === signedIn ? localError.message : null) ||
    status.error;

  const setError = (message: string | null) =>
    setLocalError(message ? {signedIn, message} : null);

  const displayName =
    status.account?.name || status.account?.email || 'Account';

  const initial = accountInitial(status.account);

  const signIn = async () => {
    const api = local();
    if (!api) return;
    setBusy(true);
    setError(null);

    try {
      const next = await api.accountSignIn();
      setAccountStatus(next);
    } catch (err) {
      setError(formatAccountError(err));
    } finally {
      setBusy(false);
    }
  };

  const signOut = async () => {
    const api = local();
    if (!api) return;
    setBusy(true);
    setError(null);

    try {
      const next = await api.accountSignOut();
      setAccountStatus(next);
      setOpen(false);
    } catch (err) {
      setError(formatAccountError(err));
    } finally {
      setBusy(false);
    }
  };

  const cancelSignIn = async () => {
    const api = local();
    if (!api) return;
    setError(null);

    try {
      const next = await api.accountCancelSignIn();
      setAccountStatus(next);
    } catch (err) {
      setError(formatAccountError(err));
    }
  };

  const isSyncing = Boolean(
    status.syncProgress || status.syncState === 'syncing',
  );

  const syncSubtitle = status.syncProgress
    ? status.account?.email && status.account.email !== displayName
      ? status.account.email
      : 'Syncing in background'
    : status.syncState === 'syncing'
      ? 'Syncing with Cloud…'
      : status.syncState === 'offline'
        ? 'Offline · changes saved locally'
        : status.syncState === 'error'
          ? 'Sync paused · retrying automatically'
          : status.account?.email && status.account.email !== displayName
            ? status.account.email
            : 'Synced with Cloud';

  const railTooltip = signedIn
    ? status.syncProgress
      ? `${displayName} · ${status.syncProgress.label}`
      : isSyncing
        ? `${displayName} · Syncing with Cloud…`
        : status.syncState === 'offline'
          ? `${displayName} · Offline`
          : displayName
    : 'Sign in';

  return (
    <Popover
      open={open}
      onOpenChange={next => {
        if (next) telemetry.track('rail_item_clicked', {item: 'account'});
        setOpen(next);
        if (!next) setError(null);
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <PopoverTrigger
              render={
                <button
                  type="button"
                  aria-label={signedIn ? displayName : 'Sign in'}
                  className={cn(
                    'relative flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-[9px] text-muted-ink outline-none transition-[background-color,color,box-shadow] duration-(--duration-fast) ease-(--ease-out) hover:bg-[color-mix(in_oklab,var(--color-floor-hover),var(--color-ink)_7%)] hover:text-ink focus-visible:outline-3 focus-visible:outline-focus-ring focus-visible:outline-solid',
                    open &&
                      'bg-[color-mix(in_oklab,var(--color-surface),var(--color-ink)_9%)] text-ink shadow-(--shadow-card-edge)',
                  )}
                />
              }
            >
              {signedIn ? (
                <span className="relative flex size-6 items-center justify-center rounded-full border border-hairline bg-floor-hover text-[11px] font-medium text-ink">
                  {initial}
                  {isSyncing && (
                    <span
                      aria-hidden="true"
                      className="absolute -right-0.5 -bottom-0.5 size-2 rounded-full border border-floor bg-ink animate-pulse"
                    />
                  )}
                </span>
              ) : (
                <UserIcon size={17} />
              )}
            </PopoverTrigger>
          }
        />
        <TooltipContent side="right" sideOffset={8}>
          {railTooltip}
        </TooltipContent>
      </Tooltip>

      <PopoverContent
        aria-label="Account"
        side="right"
        align="end"
        sideOffset={12}
        className={
          signedIn
            ? 'w-[256px] gap-0 p-1'
            : 'w-[272px] gap-0 overflow-hidden p-0'
        }
      >
        {signedIn ? (
          <>
            <div className="flex items-center gap-2.5 px-2.5 py-2">
              <span className="flex size-7 shrink-0 items-center justify-center rounded-full border border-hairline bg-floor-hover text-[11px] font-medium text-ink">
                {initial}
              </span>
              <div className="min-w-0">
                <div className="truncate type-small font-medium text-ink">
                  {displayName}
                </div>
                <div className="truncate type-caption text-muted-soft">
                  {syncSubtitle}
                </div>
              </div>
            </div>
            {status.syncProgress && (
              <div className="px-2.5 pb-2">
                <SyncProgressBar progress={status.syncProgress} compact />
                <p className="mt-1.5 text-[11px] leading-snug text-muted-soft">
                  You can keep working — your local threads stay on this
                  computer.
                </p>
              </div>
            )}
            {shownError && (
              <AccountErrorBanner
                error={shownError}
                className="mx-1.5 mb-1.5"
              />
            )}
            <div className={menuSeparatorClass} />
            <button
              type="button"
              disabled={working}
              className={cn(
                menuItemClass,
                'cursor-pointer hover:bg-floor-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50',
              )}
              onClick={() => {
                setOpen(false);
                onOpenAccountSettings();
              }}
            >
              <SlidersHorizontalIcon size={14} />
              Account &amp; Cloud settings
            </button>
            <button
              type="button"
              disabled={working}
              className={cn(
                menuItemClass,
                'cursor-pointer hover:bg-floor-hover hover:text-ink disabled:pointer-events-none disabled:opacity-50',
              )}
              onClick={() => void signOut()}
            >
              <LogOutIcon size={14} />
              Sign out
            </button>
          </>
        ) : (
          <div className="px-3.5 pt-3.5 pb-3">
            <div className="type-small font-medium text-ink">Cloud account</div>
            <p className="mt-1 type-caption leading-relaxed text-muted-soft">
              {status.unexpectedSignOut
                ? 'Your cloud session expired. Your local data is untouched — sign in again to resume syncing.'
                : 'Run cloud sandboxes and sync your threads, bots, and settings automatically. Local data stays on this computer.'}
            </p>
            {shownError && (
              <AccountErrorBanner error={shownError} className="mt-3" />
            )}
            {status.busy === 'signing-in' ? (
              <div className="mt-3 flex items-center gap-2">
                <Button className="h-8 flex-1 justify-center gap-2" disabled>
                  <Loader2Icon size={14} className="animate-spin" />
                  Waiting for browser…
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-8 px-2.5"
                  onClick={() => void cancelSignIn()}
                >
                  Cancel
                </Button>
              </div>
            ) : (
              <Button
                className="mt-3 h-8 w-full justify-center gap-2"
                disabled={working}
                onClick={() => void signIn()}
              >
                {working ? (
                  <Loader2Icon size={14} className="animate-spin" />
                ) : (
                  <GoogleMark size={14} />
                )}
                Continue with Google
              </Button>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
