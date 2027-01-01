import {type ReactNode, useState, useEffect} from 'react';

import {Button} from '@/components/ui/button';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

export type LinearData = Awaited<ReturnType<typeof host.groupLinearIssues>>;

// Workspace snapshots can replace the arrays even if the links haven't changed.
export function useLinear(
  workspaceId: string,
  input: Parameters<typeof host.groupLinearIssues>[1] | null,
  delay = input?.query ? 220 : 0,
): {data?: LinearData; message?: ReactNode} {
  const key = JSON.stringify(input);
  const [attempt, setAttempt] = useState(0);
  const request = JSON.stringify([workspaceId, key, attempt]);
  const [result, setResult] = useState<
    | {request: string; data: LinearData}
    | {request: string; error: string}
    | null
  >(null);

  useEffect(() => {
    if (key === 'null') return;
    let active = true;
    const timer = setTimeout(() => {
      host
        .groupLinearIssues(workspaceId, JSON.parse(key))
        .then(data => {
          if (active) setResult({request, data});
        })
        .catch((err: unknown) => {
          if (active) setResult({request, error: ipcErrorMessage(err)});
        });
    }, delay);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [workspaceId, key, delay, request]);

  if (!input) return {};
  if (result?.request !== request)
    return {
      message: (
        <output className="type-caption text-muted-soft">
          Loading Linear…
        </output>
      ),
    };
  if ('error' in result)
    return {
      message: (
        <div
          role="alert"
          className="flex items-center gap-2 type-caption text-danger"
        >
          <span className="min-w-0 flex-1 wrap-anywhere">
            Couldn’t load Linear. {result.error}
          </span>
          <Button
            variant="outline"
            size="xs"
            onClick={() => setAttempt(n => n + 1)}
          >
            Retry
          </Button>
        </div>
      ),
    };

  return result;
}

export type Source = LinearData['projects'][number];
export type InitiativeSource = NonNullable<LinearData['initiatives']>[number];
export interface Link {
  id: string;
  label: string;
  field: 'issueIds' | 'linearProjectIds' | 'linearInitiativeIds';
}
