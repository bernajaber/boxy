import {CloudIcon, RefreshCwIcon, SmartphoneIcon} from 'lucide-react';
import {type ReactElement, useState} from 'react';

import {startSignIn} from '@/app/sign-in';
import {GoogleMark} from '@/components/google-mark';
import {Logo} from '@/components/logo';
import {Button} from '@/components/ui/button';
import {PRIMARY_ACTION} from '@/features/onboarding/actions';
import {cn} from '@/lib/utils';

const PERKS = [
  {icon: CloudIcon, text: 'Threads keep running in the cloud'},
  {icon: SmartphoneIcon, text: 'Pick them up from your phone or browser'},
  {icon: RefreshCwIcon, text: 'Workspaces, bots and settings stay in sync'},
];

/**
 * The web client's front door on an accounts' server: the n8n symbol, what signing in gets you, and one button
 * (Google or the local stand-in behind it). Laid out like onboarding's welcome step so the two feel like one product.
 */
export function SignInPage({
  base,
  provider,
  error: initial,
}: {
  base: string;
  provider: 'google' | 'local';
  error?: string;
}): ReactElement {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(initial);
  const label = provider === 'google' ? 'Continue with Google' : 'Continue';

  return (
    <main className="flex h-full flex-col overflow-y-auto text-body [background:var(--canvas-image),var(--color-canvas)]">
      <div className="mx-auto flex w-full max-w-[400px] flex-1 animate-in flex-col justify-center px-6 py-10 duration-300 fade-in">
        <Logo size={56} />
        <h1 className="mt-6 type-h1 text-ink">Welcome to Boxy</h1>
        <p className="mt-2 type-body text-muted-ink">
          Sign in to hand over your work and follow it from anywhere.
        </p>

        <ul className="mt-8 space-y-3 type-small text-ink">
          {PERKS.map(({icon: Icon, text}) => (
            <li key={text} className="flex items-center gap-3">
              <Icon size={15} className="shrink-0 text-muted-ink" />
              {text}
            </li>
          ))}
        </ul>

        {error && (
          <p role="alert" className="mt-6 type-small text-error-ink">
            {error}
          </p>
        )}

        <Button
          size="lg"
          disabled={busy}
          className={cn(PRIMARY_ACTION, 'mt-8 w-full justify-center gap-2')}
          onClick={() => {
            setBusy(true);
            setError(undefined);
            startSignIn(base).catch((err: unknown) => {
              setError(err instanceof Error ? err.message : String(err));
              setBusy(false);
            });
          }}
        >
          {provider === 'google' && <GoogleMark size={16} />}
          {busy ? 'Opening sign-in…' : label}
        </Button>
      </div>
    </main>
  );
}
