import {Logo} from '@/components/logo';
import {Button} from '@/components/ui/button';

interface AppLoadingProps {
  error?: string | null;
  onRetry?: () => void;
  onSkip?: () => void;
}

/** Shown until settings, workspace and session first arrive: the logo and a line, on a draggable window. */
export function AppLoading({error, onRetry, onSkip}: AppLoadingProps) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-5 px-6 text-center select-none [-webkit-app-region:drag]">
      <Logo
        size={56}
        className={
          error ? undefined : 'animate-pulse motion-reduce:animate-none'
        }
      />
      {error ? (
        <div className="flex max-w-md flex-col items-center gap-3 [-webkit-app-region:no-drag]">
          <p className="type-small text-ink">
            {onSkip
              ? "Couldn't open the last thread."
              : "Couldn't connect to Boxy."}
          </p>
          <p className="type-caption text-muted-ink break-words select-text">
            {error}
          </p>
          {(onRetry || onSkip) && (
            <div className="flex items-center gap-2">
              {onRetry && (
                <Button size="sm" variant="outline" onClick={onRetry}>
                  Retry
                </Button>
              )}
              {onSkip && (
                <Button size="sm" variant="ghost" onClick={onSkip}>
                  Skip to workspace
                </Button>
              )}
            </div>
          )}
        </div>
      ) : (
        <p className="type-small text-muted-ink">Connecting the nodes…</p>
      )}
    </div>
  );
}
