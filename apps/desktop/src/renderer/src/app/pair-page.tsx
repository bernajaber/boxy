import {API_ROUTES} from '@n8n-werk/protocol/constants';
import {type FormEvent, useState} from 'react';

import {Button} from '@/components/ui/button';
import {Input} from '@/components/ui/input';

function deviceName(): string {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac/.test(ua)
        ? 'Mac'
        : /Windows/.test(ua)
          ? 'Windows'
          : 'Linux';

  return `Browser on ${os}`;
}

/** The web client's sign-in: trades the six-digit code from the cloud host's log for this device's own token. */
export function PairPage({
  base,
  onPaired,
}: {
  /** Where the cloud host's API is. */
  base: string;
  onPaired: (token: string) => void;
}) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);

    try {
      const res = await fetch(`${base}${API_ROUTES.pair}`, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({code, name: deviceName()}),
      });

      const body = (await res.json()) as {token?: string; error?: string};
      if (!res.ok || !body.token)
        throw new Error(body.error ?? 'Pairing failed.');
      onPaired(body.token);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  };

  return (
    <main className="flex h-full items-center justify-center p-6">
      <form
        onSubmit={e => void submit(e)}
        className="flex w-full max-w-sm flex-col gap-3"
      >
        <h1 className="text-ink">Pair this device</h1>
        <p className="type-small text-muted-ink">
          Enter the six-digit code from the cloud host&apos;s log. Each device
          gets its own access, which you can revoke later.
        </p>
        <Input
          autoFocus
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123456"
          value={code}
          onChange={e => setCode(e.target.value)}
        />
        {error && <p className="type-small text-error-ink">{error}</p>}
        <Button type="submit" disabled={busy || code.trim().length < 6}>
          Pair
        </Button>
      </form>
    </main>
  );
}
