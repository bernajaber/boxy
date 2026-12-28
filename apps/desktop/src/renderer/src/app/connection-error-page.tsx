import {useState} from 'react';

import {Button} from '@/components/ui/button';

export function ConnectionErrorPage({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}): React.JSX.Element {
  const [retrying, setRetrying] = useState(false);

  return (
    <div className="flex min-h-screen items-center justify-center bg-floor p-6 text-ink">
      <div className="w-full max-w-sm rounded-2xl border border-hairline bg-surface p-6 text-center shadow-sm">
        <h1 className="type-title text-ink">Couldn&apos;t reach Boxy</h1>
        <p className="mt-2 type-small text-muted-ink">{message}</p>
        <Button
          className="mt-5 w-full"
          disabled={retrying}
          onClick={() => {
            setRetrying(true);
            onRetry();
          }}
        >
          {retrying ? 'Retrying…' : 'Try again'}
        </Button>
      </div>
    </div>
  );
}
