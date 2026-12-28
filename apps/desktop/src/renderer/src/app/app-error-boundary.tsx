import {Component, type ErrorInfo, type ReactNode} from 'react';

import {Button} from '@/components/ui/button';
import {telemetry} from '@/lib/telemetry';

import {DesktopDragBar} from './window-bar';

interface State {
  error: Error | null;
}

/**
 * Catches uncaught render or lazy-load errors so the window never collapses to an empty dark canvas.
 */
export class AppErrorBoundary extends Component<{children: ReactNode}, State> {
  override state: State = {error: null};

  static getDerivedStateFromError(error: Error): State {
    return {error};
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('Unhandled render error:', error, info.componentStack);
    telemetry.captureError(error, {
      error_source: 'react_boundary',
      handled: true,
    });
  }

  override render(): ReactNode {
    if (!this.state.error) return this.props.children;

    return (
      <div className="flex h-full flex-col">
        <DesktopDragBar />
        <main className="flex min-h-0 flex-1 items-center justify-center p-6">
          <div className="flex w-full max-w-md flex-col gap-3">
            <h1 className="type-title text-ink">Something went wrong</h1>
            <p className="type-small text-muted-ink">
              The view crashed while rendering. Reload to pick up where you left
              off.
            </p>
            {this.state.error.message && (
              <p className="type-mono rounded-md bg-surface px-3 py-2 text-xs text-muted-ink break-words">
                {this.state.error.message}
              </p>
            )}
            <div>
              <Button onClick={() => location.reload()}>Reload</Button>
            </div>
          </div>
        </main>
      </div>
    );
  }
}

export function StartupError({error}: {error: Error}): ReactNode {
  return (
    <div className="flex h-full flex-col">
      <DesktopDragBar />
      <main className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="flex w-full max-w-md flex-col gap-3">
          <h1 className="type-title text-ink">Couldn&apos;t start Boxy</h1>
          <p className="type-small text-muted-ink">
            The local server didn&apos;t start in time. Retry to try starting it
            again.
          </p>
          {error.message && (
            <p className="type-mono rounded-md bg-surface px-3 py-2 text-xs text-muted-ink break-words">
              {error.message}
            </p>
          )}
          <div>
            <Button onClick={() => location.reload()}>Retry</Button>
          </div>
        </div>
      </main>
    </div>
  );
}
