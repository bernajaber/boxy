import type {Worktree} from '@n8n-werk/protocol/host-api/types';
import {cn} from 'cn';
import {ArrowRightIcon} from 'lucide-react';
import {useState} from 'react';

import {TAB_ACTION, TAB_ACTION_PRIMARY} from '@/components/composer-tab';
import {Button} from '@/components/ui/button';
import {host} from '@/lib/host';
import {ipcErrorMessage} from '@/lib/ipc-error';

const plural = (n: number) => `${n} ${n === 1 ? 'thread' : 'threads'}`;

/**
 * A worktree that can't be used, e.g. its folder was deleted outside n8n Werk, with the ways out. Both delete the
 * worktree: its threads move to Local, where they carry on in the project's main checkout, or are archived. With no
 * threads there, deleting it is all there is to do.
 *
 * `page` fills a new thread's page, under the mascot; `banner` sits above an open thread's composer.
 */
export function WorktreeErrorCard({
  workspaceId,
  worktree,
  threads,
  layout = 'banner',
}: {
  workspaceId: string;
  worktree: Worktree;
  /** How many threads work in the worktree, the open one included. */
  threads: number;
  layout?: 'page' | 'banner';
}) {
  const [busy, setBusy] = useState<'local' | 'archive' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const local = worktree.placement === 'cloud' ? 'Cloud' : 'Local';
  const missing = /not found/i.test(worktree.problem ?? '');
  const repo = worktree.repos.find(r => r.branch) ?? worktree.repos[0];

  const remove = (to: 'local' | 'archive') => {
    if (busy) return;
    setBusy(to);
    setError(null);
    void host
      .removeWorktree(workspaceId, worktree.id, {threads: to, force: false})
      .catch((err: unknown) => {
        setError(ipcErrorMessage(err));
        setBusy(null);
      });
  };

  const title = missing
    ? `The ${worktree.name} worktree is gone`
    : `${worktree.name} can’t be used`;

  const why = missing
    ? 'It was deleted outside Boxy'
    : (worktree.problem ?? 'Its checkout can’t be opened');

  const actions = (
    <>
      {threads > 0 && (
        <Button
          variant="ghost"
          disabled={busy !== null}
          onClick={() => remove('archive')}
          className="text-muted-ink"
        >
          {busy === 'archive'
            ? 'Archiving…'
            : threads === 1
              ? 'Archive thread'
              : `Archive ${plural(threads)}`}
        </Button>
      )}
      <Button disabled={busy !== null} onClick={() => remove('local')}>
        {threads === 0
          ? busy
            ? 'Deleting…'
            : 'Delete worktree'
          : busy === 'local'
            ? 'Moving…'
            : `Move to ${local}`}
        {threads > 0 && busy === null && <ArrowRightIcon />}
      </Button>
    </>
  );

  if (layout === 'page')
    return (
      <div
        role="alert"
        aria-busy={busy !== null}
        className="flex w-full flex-col items-center gap-5"
      >
        <div className="flex max-w-[440px] flex-col gap-1.5">
          <h1 className="text-[20px] leading-tight font-normal text-ink">
            {title}
          </h1>
          <p className="type-small text-pretty text-muted-ink">
            {why}, so nothing can run here.{' '}
            {threads === 0
              ? `Delete the worktree to start new threads in ${local}.`
              : `Move its ${plural(threads)} to ${local} to carry on in the workspace’s main checkout.`}
          </p>
        </div>
        {error && <p className="type-small text-error-ink">{error}</p>}
        <div className="flex items-center gap-2">{actions}</div>
      </div>
    );

  // One line, like the bars above the composer: what happened, then the two ways out as the bars' small buttons.
  return (
    <div
      role="alert"
      aria-busy={busy !== null}
      className="flex items-center gap-1.5 rounded-[16px] border border-hairline bg-surface py-1.5 pr-2 pl-4 type-caption"
    >
      <span
        title={repo?.path}
        className={cn(
          'min-w-0 flex-1 truncate',
          error ? 'text-error-ink' : 'text-ink',
        )}
      >
        {error ?? (
          <>
            {title}
            <span className="text-muted-ink">
              {' '}
              · {missing ? 'deleted outside Boxy' : why}
            </span>
          </>
        )}
      </span>
      <button
        type="button"
        disabled={busy !== null}
        onClick={() => remove('archive')}
        className={TAB_ACTION}
      >
        {busy === 'archive' ? 'Archiving…' : 'Archive'}
      </button>
      <button
        type="button"
        disabled={busy !== null}
        onClick={() => remove('local')}
        className={cn(TAB_ACTION, TAB_ACTION_PRIMARY)}
      >
        {busy === 'local' ? 'Moving…' : `Move to ${local}`}
      </button>
    </div>
  );
}
