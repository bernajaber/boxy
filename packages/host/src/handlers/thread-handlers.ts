import {randomUUID} from 'node:crypto';
import {basename} from 'node:path';

import {
  appendCommitTrailers,
  generateThreadNames,
  generateThreadTitle,
  minimalReasoning,
  modelInputs,
  resolveModel,
  streamBtwAnswer,
} from '@n8n-werk/core';
import type {Attachment} from '@n8n-werk/protocol';
import type {
  AttachmentInput,
  Checkout,
} from '@n8n-werk/protocol/host-api/inputs';
import type {ThreadContext} from '@n8n-werk/protocol/host-api/types';

import type {AppContext} from '../app-context';
import {readCodeGuide} from '../canvas/code-guide';
import {CloudOffError} from '../cloud/cloud';
import {type Handlers, WorktreeNotFoundError} from '../dispatcher';
import {requireDesktop} from '../env';
import type {OtherThread} from '../git/thread-commit';
import {CloudThreadGit} from '../git/thread-git/cloud';
import {LocalThreadGit} from '../git/thread-git/local';
import type {ThreadGit} from '../git/thread-git/thread-git';
import {inheritedLinearLineage} from '../issues/linear-triggers';
import {requireProjects} from '../issues/projects-flag';
import type {ThreadMeta} from '../stores/workspace-store';
import {NEW_THREAD_TITLE, titleFrom} from '../stores/workspace/thread-index';
import {smallThreadModel} from '../thread-model';
import {destroyThread} from '../threads/archive-purge';
import {artifactsIn, RECENT_THREADS} from '../threads/artifacts';
import {
  attachmentImage,
  attachmentPreview,
  attachmentReader,
  attachmentText,
  openAttachment,
  type PreparedAttachment,
  prepareAttachment,
  saveImage,
  writeAttachment,
} from '../threads/attachments';
import {forkThreadData} from '../threads/fork';
import {
  expandWithSubthreads,
  threadAfterArchive,
} from '../threads/sidebar-order';
import {chooseModel, threadOwnSettings} from '../threads/thread-defaults';
import {createTopicTracker} from '../threads/thread-topics';
import {
  EARLIER_EVENT_PAGE,
  earlierEventsPage,
  searchThreadsView,
} from '../views/workspace';
import {
  ensureWorktreeReadyForSend,
  worktreeService,
  type WorktreeService,
} from '../worktrees/worktree-service';

/** How long a new worktree waits for a model-written title and branch name before using the first words of the message. */
const NAMES_TIMEOUT_MS = 4000;

function diagnostic(stage: string, metadata: Record<string, boolean> = {}) {
  if (!process.env.BOXY_DIAG_DIR) return;
  const bits = [
    'freshWorktree',
    'hasActiveThread',
    'hasWorkspace',
    'hasWorktree',
  ]
    .map(key => (metadata[key] === undefined ? '-' : metadata[key] ? '1' : '0'))
    .join('');
  console.log(`BOXY_DIAG|${stage}|${bits}`);
}

type ThreadHandlers = Pick<
  Handlers,
  | 'newThread'
  | 'createReviewThread'
  | 'openThread'
  | 'openOverview'
  | 'openBoard'
  | 'prefetchThread'
  | 'coverThread'
  | 'setThreadLayout'
  | 'ackPaneCommand'
  | 'renameThread'
  | 'pinThread'
  | 'deleteThread'
  | 'forkThread'
  | 'rewindThread'
  | 'archiveThreads'
  | 'getSession'
  | 'threadEventsSince'
  | 'getEarlierThreadEvents'
  | 'getToolCallDetail'
  | 'searchThreads'
  | 'send'
  | 'sendMessage'
  | 'queueMessage'
  | 'queuedMessage'
  | 'setBotQueuePaused'
  | 'setThreadActivity'
  | 'askBtw'
  | 'cancelBtw'
  | 'sendToThread'
  | 'messageThread'
  | 'startThread'
  | 'markThreadsRead'
  | 'attachmentPreview'
  | 'attachmentImage'
  | 'openAttachment'
  | 'stagePendingPage'
  | 'stagePendingFile'
  | 'saveImage'
  | 'attachmentText'
  | 'getThreadContext'
  | 'getAgentTranscript'
  | 'getCodeGuide'
  | 'listWorkspaceArtifacts'
  | 'getFileDiff'
  | 'getFileDiffs'
  | 'getGitState'
  | 'commitChanges'
  | 'getSharedChanges'
  | 'stageForAgent'
  | 'pushChanges'
  | 'pullChanges'
  | 'discardChanges'
  | 'getBranchLog'
  | 'getStagedChanges'
  | 'getUnstagedChanges'
  | 'stagePaths'
  | 'unstagePaths'
  | 'watchCheckout'
  | 'unwatchCheckout'
  | 'commitStaged'
  | 'getBranchPr'
  | 'postPrReview'
>;

export function threadHandlers(
  ctx: AppContext,
  worktrees: WorktreeService = worktreeService(ctx),
): ThreadHandlers {
  diagnostic('host-start');
  const {settings, store} = ctx;
  /** In-flight `/btw` side questions, at most one per thread. */
  const btwRuns = new Map<string, AbortController>();
  const topicTracker = createTopicTracker(ctx);

  /** Defer topic backfill so opening/reconnecting a thread never races a full-history load against eventTail. */
  const scheduleTopicBackfill = (id: string) => {
    setTimeout(() => {
      if (store.activeThreadId === id) void topicTracker.ensureBackfilled(id);
    }, 2000).unref();
  };

  /**
   * Takes ownership of a thread before starting or queueing a turn:
   * - Changes nothing while another host runs the thread: what's sent waits in its inbox for that host.
   * - Reclaims ownership for this host (both cloud and desktop), so desktop isn't locked out by NotThreadOwner
   *   after web/mobile messaged a thread.
   * - On a cloud-only host, promotes placement to 'cloud' and clears any local-only worktreeId so the turn runs
   *   cleanly on the project's cloud checkout instead of crashing after mutating metadata.
   */
  const claim = async (threadId: string) => {
    const thread = store.thread(threadId);
    if (!thread) return;

    if (await store.runsElsewhere(threadId)) return;

    let changed = false;

    if (thread.privateTo) {
      store.updateThread(threadId, {
        privateTo: undefined,
        mcpServers: undefined,
      });

      ctx.threads.invalidate(threadId);
      changed = true;
    }

    if (store.claimThreadOwnership(threadId)) changed = true;

    if (ctx.env.cloudOnly) {
      const worktree = thread.worktreeId
        ? store.workspaceRepo.worktree(thread.workspaceId, thread.worktreeId)
        : undefined;

      const dropLocalWorktree =
        Boolean(thread.worktreeId) &&
        (!worktree || worktree.placement !== 'cloud');

      if (thread.placement !== 'cloud' || dropLocalWorktree) {
        store.updateThread(threadId, {
          placement: 'cloud',
          ...(dropLocalWorktree ? {worktreeId: null} : {}),
        });

        changed = true;
      }
    }

    if (changed) ctx.broadcastWorkspace();
  };

  /**
   * Coalesces simultaneous identical git read RPCs (e.g. multiple hooks mounting or reacting to the same tick) into a
   * single in-flight execution. Bounded to a short window so a file edit arriving mid-read on a slow repo never
   * coalesces onto a stale read, and never shares across a host git mutation (`gitLocks.version` changes or busy).
   */
  const SHARE_GIT_READ_MS = 100;
  const inflightGit = new Map<
    string,
    {at: number; locks: number; result: Promise<unknown>}
  >();

  const shareGitRead = <T>(key: string, read: () => Promise<T>): Promise<T> => {
    const now = Date.now();
    const existing = inflightGit.get(key);

    if (
      existing &&
      now - existing.at < SHARE_GIT_READ_MS &&
      existing.locks === ctx.gitLocks.version &&
      !ctx.gitLocks.anyBusy()
    ) {
      return existing.result as Promise<T>;
    }

    const result = read();
    const entry = {at: now, locks: ctx.gitLocks.version, result};
    inflightGit.set(key, entry);
    void result
      .catch(() => undefined)
      .then(() => {
        if (inflightGit.get(key) === entry) inflightGit.delete(key);
      });

    return result;
  };

  const atKey = (
    at:
      | string
      | {workspaceId: string; worktreeId: string | null; placement?: string},
  ) =>
    typeof at === 'string'
      ? `t:${at}`
      : `c:${at.workspaceId}:${at.worktreeId ?? ''}:${at.placement ?? ''}`;

  return {
    newThread(workspaceId, worktreeId, placement, parentId, groupId) {
      if (groupId !== undefined) {
        requireProjects(ctx);
        if (worktreeId)
          throw new Error('A worktree already determines the project.');
        store.threadGroup(workspaceId, groupId);
      }

      // A sub-thread works where its parent does, and starts linked to it once its first message is sent.
      if (parentId) {
        const parent = store.thread(parentId);
        if (!parent || parent.workspaceId !== workspaceId)
          throw new Error('Thread not found.');
        if (parent.archivedAt)
          throw new Error('Restore the thread to start a sub-thread of it.');
        if (
          groupId !== undefined &&
          (parent.worktreeId ||
            groupId !== (parent.workspaceGroupId ?? 'default'))
        )
          throw new Error('A sub-thread inherits its parent’s project.');
        if (parent.startedBy) throw new Error('Sub-threads go one level deep.');
        if (ctx.cloudHidden(parent)) throw new CloudOffError();
        if (ctx.bots.ofWorkspace(workspaceId))
          throw new Error('A bot has just the one conversation.');
        ctx.activate(
          workspaceId,
          null,
          parent.worktreeId ?? null,
          parent.placement ?? 'local',
          parent.id,
          parent.workspaceGroupId,
        );

        return;
      }

      const project = store.workspace(workspaceId);
      if (!project) throw new Error('Project not found.');
      // A bot's place keeps its one conversation.
      if (ctx.bots.ofWorkspace(workspaceId))
        throw new Error('A bot has just the one conversation.');
      const rawWorktree = worktreeId
        ? project.worktrees?.find(w => w.id === worktreeId)
        : undefined;

      if (worktreeId && !rawWorktree) throw new WorktreeNotFoundError();
      // On a cloud-only host, drop a local-only worktreeId so starting a new cloud thread from a synced
      // local-worktree thread opens in the cloud checkout rather than failing on the local worktree.
      const worktree =
        ctx.env.cloudOnly && rawWorktree && rawWorktree.placement !== 'cloud'
          ? undefined
          : rawWorktree;

      const effectiveWorktreeId = worktree ? (worktreeId ?? null) : null;
      // A worktree is on one machine, so its threads run there: the place decides, not the switch.
      const where = worktree
        ? (worktree.placement ?? 'local')
        : (placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local'));

      if (where === 'cloud' && !ctx.cloud.enabled) throw new CloudOffError();
      if (!ctx.placements().includes(where))
        throw new Error(
          where === 'cloud'
            ? (ctx.cloud.setupProblem() ??
                'Cloud threads need a cloud sandbox. Set one up in Settings.')
            : 'Threads on this host run in the cloud.',
        );
      ctx.activate(
        workspaceId,
        null,
        effectiveWorktreeId,
        where,
        null,
        groupId,
      );
    },

    createReviewThread(workspaceId, worktreeId, title) {
      const project = store.workspace(workspaceId);
      if (!project) throw new Error('Project not found.');
      if (ctx.bots.ofWorkspace(workspaceId))
        throw new Error('A bot has just the one conversation.');
      const rawWorktree = worktreeId
        ? project.worktrees?.find(w => w.id === worktreeId)
        : undefined;

      if (worktreeId && !rawWorktree) throw new WorktreeNotFoundError();
      const worktree =
        ctx.env.cloudOnly && rawWorktree && rawWorktree.placement !== 'cloud'
          ? undefined
          : rawWorktree;

      const where = worktree
        ? (worktree.placement ?? 'local')
        : ctx.defaultPlacementFor
          ? ctx.defaultPlacementFor(workspaceId)
          : ctx.env.cloudOnly
            ? 'cloud'
            : 'local';

      if (where === 'cloud' && !ctx.cloud.enabled) throw new CloudOffError();
      const modelId = settings.modelFor(null)?.id;
      const thread = store.createThread(
        workspaceId,
        title?.trim() || 'Code review',
        modelId,
        worktree?.id,
        where,
        threadOwnSettings(settings, modelId),
      );

      ctx.broadcastWorkspace();
      ctx.activate(workspaceId, thread.id);

      return thread.id;
    },

    openThread(id) {
      const meta = store.thread(id);
      if (!meta) throw new Error('Thread not found.');
      if (ctx.cloudHidden(meta)) throw new CloudOffError();
      ctx.activate(meta.workspaceId, id);
      scheduleTopicBackfill(id);
    },

    openOverview(workspaceId) {
      if (!store.workspace(workspaceId)) throw new Error('Project not found.');
      if (ctx.bots.ofWorkspace(workspaceId))
        throw new Error('A bot has just the one conversation.');
      ctx.store.batch(() => store.setOverview(workspaceId));
      ctx.broadcastWorkspace();
      void ctx.broadcastSession();
    },

    openBoard(workspaceId) {
      if (!store.workspace(workspaceId)) throw new Error('Project not found.');
      if (ctx.bots.ofWorkspace(workspaceId))
        throw new Error('A bot has just the one conversation.');
      ctx.store.batch(() => store.setBoard(workspaceId));
      ctx.broadcastWorkspace();
      void ctx.broadcastSession();
    },

    prefetchThread(id) {
      const meta = store.thread(id);
      if (!meta || ctx.cloudHidden(meta)) return;
      ctx.threads.prefetch(id);
    },

    coverThread(covered) {
      ctx.coverThread(covered);
    },
    setThreadLayout(threadId, layout) {
      ctx.setThreadLayout(threadId, layout);
    },
    ackPaneCommand(ack) {
      ctx.ackPaneCommand(ack);
    },

    renameThread(id, title) {
      const trimmed = title.trim();
      if (trimmed) store.updateThread(id, {title: trimmed});
      ctx.broadcastWorkspace();
    },

    pinThread(id, pinned) {
      if (!store.thread(id)) throw new Error('Thread not found.');
      store.updateThread(id, {pinned: pinned || undefined});
      ctx.broadcastWorkspace();
    },

    deleteThread(id) {
      const meta = store.thread(id);
      if (!meta) return;
      // A bot's conversation goes only with the bot.
      if (ctx.bots.ofThread(id))
        throw new Error("A bot's conversation can't be deleted.");
      const wasActive = store.activeThreadId === id;
      btwRuns.get(id)?.abort();
      btwRuns.delete(id);
      run(destroyThread(ctx, id).then(() => undefined));
      if (wasActive)
        ctx.activate(meta.workspaceId, null, meta.worktreeId, meta.placement);
      else ctx.broadcastWorkspace();
    },

    async forkThread(id, turns) {
      const meta = store.thread(id);
      if (!meta) throw new Error('Thread not found.');
      if (ctx.bots.ofWorkspace(meta.workspaceId))
        throw new Error('A bot has just the one conversation.');
      const source = await ctx.threads.data(id);
      const {
        thread: fork,
        data,
        persist,
      } = store.prepareFork(id, turns, forkId =>
        forkThreadData(source, turns, forkId),
      );

      ctx.threads.seedFork(fork.id, data, persist);
      ctx.activate(fork.workspaceId, fork.id);
    },

    async rewindThread(id, turns, text) {
      const trimmed = text.trim();
      if (!trimmed) throw new Error('Enter a message to resend.');
      const meta = store.thread(id);
      if (!meta) throw new Error('Thread not found.');

      const refuseWhileBusy = () => {
        if (ctx.threads.busy(id) || ctx.isStartingTurn(id))
          throw new Error('Wait for the agent to finish before editing.');
      };

      refuseWhileBusy();
      await claim(id);
      refuseWhileBusy();

      let hasAttachments = false;
      await ctx.holdForEdit(id, async start => {
        btwRuns.get(id)?.abort();
        btwRuns.delete(id);
        ctx.queue.clear(id);

        const {attachments} = await ctx.threads.rewind(id, turns);
        hasAttachments = attachments.length > 0;

        const patch: Partial<
          Pick<ThreadMeta, 'topics' | 'topicsCheckedTurns' | 'updatedAt'>
        > = {updatedAt: Date.now()};

        if (meta.topics?.length) {
          const kept = meta.topics.filter(t => t.turnIndex < turns);
          patch.topics = kept.length ? kept : undefined;
        }

        if (meta.topicsCheckedTurns !== undefined) {
          patch.topicsCheckedTurns = Math.min(meta.topicsCheckedTurns, turns);
        }

        store.updateThread(id, patch);
        ctx.broadcastWorkspace();

        // Only the user edits a message of theirs, so the text is their own.
        const message = {
          text: trimmed,
          attachments,
          edited: true as const,
          typed: true as const,
        };

        if (ctx.gitQueue.holds(id)) ctx.queue.add(id, message, {first: true});
        else await start(message);
      });

      ctx.trackMessageSent?.(id, {
        delivery: 'edit',
        typed: true,
        edited: true,
        hasAttachments,
      });

      if (turns > 0) void topicTracker.onMessageSent(id, trimmed);
    },

    archiveThreads(ids, archived, next) {
      const now = Date.now();
      let leftActive: ThreadMeta | null = null;
      const targets = archived
        ? expandWithSubthreads(
            store.threads,
            ids.filter(id => store.thread(id) && !ctx.bots.ofThread(id)),
          )
        : ids;

      for (const id of targets) {
        const meta = store.thread(id);
        if (!meta) continue;
        // A bot's conversation stays; one archived before is let back.
        if (archived && ctx.bots.ofThread(id)) continue;

        if (archived) {
          if (ctx.threads.status(id) !== 'idle') {
            run(ctx.tell(id, {type: 'session.cancel'}));
          }

          ctx.queue.clear(id);
          ctx.threads.stopJobs(id);
          if (store.activeThreadId === id) leftActive = meta;
        }

        store.updateThread(id, {archivedAt: archived ? now : undefined});
      }

      // An archived thread doesn't stay open: the list it was archived from names the one to open (the row below it),
      // else the one below it in its project's list does, or a blank thread there when it was the only one.
      if (leftActive) {
        const named = next ? store.thread(next) : undefined;
        const open =
          named && !named.archivedAt
            ? named
            : threadAfterArchive(
                store.threads.filter(t => !ctx.cloudHidden(t)),
                leftActive,
              );

        if (open) ctx.activate(open.workspaceId, open.id);
        else
          ctx.activate(
            leftActive.workspaceId,
            null,
            leftActive.worktreeId,
            leftActive.placement,
          );
      } else ctx.broadcastWorkspace();
    },

    async getSession() {
      await ctx.syncFromDisk();

      if (store.activeThreadId) {
        scheduleTopicBackfill(store.activeThreadId);
      }

      return ctx.sessionInfo();
    },

    threadEventsSince(threadId, seq) {
      if (!store.thread(threadId)) throw new Error('No such thread.');

      return ctx.threads.eventsSince(threadId, seq);
    },

    async getEarlierThreadEvents(threadId, beforeSeq, limit) {
      if (!store.thread(threadId)) throw new Error('No such thread.');
      const paged = ctx.threads.eventsBefore
        ? await ctx.threads.eventsBefore(
            threadId,
            beforeSeq,
            limit ?? EARLIER_EVENT_PAGE,
          )
        : null;

      if (paged) return paged;
      const allEvents = await ctx.threads.events(threadId);

      return earlierEventsPage(allEvents, beforeSeq, limit);
    },

    async getToolCallDetail(threadId, seqs) {
      if (!store.thread(threadId)) throw new Error('No such thread.');

      return ctx.threads.getToolCallDetail(threadId, seqs);
    },

    searchThreads(query, opts) {
      return searchThreadsView(ctx, query, opts);
    },

    async send(msg) {
      if (msg.type === 'session.message')
        throw new Error('Messages are sent with sendMessage.');
      const threadId = store.activeThreadId;
      if (!threadId) return;

      if (msg.type === 'approval.respond') {
        ctx.telemetry.track('approval_responded', {
          decision:
            msg.decision === 'reject'
              ? 'deny'
              : msg.remember?.length
                ? 'always'
                : 'approve',
          tool_name: ctx.approvalToolName(msg.requestId),
        });
      } else if (msg.type === 'session.cancel' && ctx.threads.busy(threadId)) {
        ctx.telemetry.track('turn_steered', {mode: 'cancel'});
      }

      await ctx.tell(threadId, msg);
    },

    async sendMessage({text, attachments, intent, freshWorktree, typed}) {
      diagnostic('send-start', {
        freshWorktree: Boolean(freshWorktree),
        hasActiveThread: Boolean(store.activeThreadId),
        hasWorkspace: Boolean(store.activeWorkspaceId),
      });
      // Read before waiting on images or worktree creation, so the message goes where the user sent it even if they switch meanwhile.
      let threadId = store.activeThreadId;
      // The guess at this message is used up (or wasn't it); one still coming back is stale.
      if (threadId) ctx.promptSuggestions.clear(threadId);
      const workspaceId = store.activeWorkspaceId;
      const draftWorktreeId = store.draftWorktreeId;
      const placement = ctx.env.cloudOnly ? 'cloud' : store.draftPlacement;
      const draftParentId = store.draftParentId;
      const draftGroupId = store.draftGroupId;
      let expectedDraftWorktreeId = draftWorktreeId;
      let expectedDraftGroupId = draftGroupId;
      const prepared = await prepareAttachments(attachments);
      diagnostic('attachments-ready');
      const created = !threadId;
      // Written together with the branch name when a new worktree needed one, so there is no title to fetch later.
      let modelTitle: string | null = null;

      if (!threadId) {
        // A blank thread becomes real with its first message.
        if (!workspaceId) throw new Error('Create a project to start.');
        ctx.runtime(workspaceId, null);
        let worktreeId = draftWorktreeId ?? undefined;

        // A sub-thread works where its parent does, so it never moves to a worktree of its own.
        if (!worktreeId && freshWorktree && !intent && !draftParentId) {
          diagnostic('worktree-start');
          worktreeId =
            (await worktrees.createForNewThread(
              workspaceId,
              placement,
              text,
              async () => {
                const names = await suggestNames(text, workspaceId);
                modelTitle = names.title;

                return names.slug ?? names.title;
              },
              undefined,
              createdId => {
                // Drafted in a named project: assign the worktree before publishing the binding or awaiting setup,
                // because binding clears `draftGroupId` and a failed setup retry skips `createForNewThread`.
                if (
                  draftGroupId &&
                  store
                    .workspace(workspaceId)
                    ?.groups?.some(g => g.id === draftGroupId)
                ) {
                  store.moveWorktreesToGroup(workspaceId, draftGroupId, [
                    createdId,
                  ]);
                }

                // Bind the blank draft to the created worktree before setup runs so a retry after failed/cancelled
                // setup reuses the same checkout instead of allocating a second worktree, while preserving the
                // initiating draft's exact placement, parent, and project group identity.
                if (
                  store.activeWorkspaceId === workspaceId &&
                  !store.activeThreadId &&
                  store.draftWorktreeId === draftWorktreeId &&
                  store.draftPlacement === placement &&
                  store.draftParentId === draftParentId &&
                  store.draftGroupId === draftGroupId
                ) {
                  ctx.activate(
                    workspaceId,
                    null,
                    createdId,
                    placement,
                    draftParentId,
                    draftGroupId,
                  );

                  expectedDraftWorktreeId = store.draftWorktreeId;
                  expectedDraftGroupId = store.draftGroupId;
                }
              },
            )) ?? undefined;
        } else if (worktreeId) {
          // Ensure an existing worktree draft is ready (retrying failed/interrupted setup on the same checkout)
          // BEFORE creating or activating a thread so failed setup never leaves an empty conversation.
          await ensureWorktreeReadyForSend(ctx, workspaceId, worktreeId);
        }

        diagnostic('worktree-ready', {hasWorktree: Boolean(worktreeId)});
        diagnostic('before-thread-create', {hasWorktree: Boolean(worktreeId)});
        const title =
          modelTitle ||
          text.trim() ||
          attachments
            .map(a => ('path' in a ? basename(a.path) : a.name))
            .join(', ');

        const modelId = settings.modelFor(null)?.id;
        const startedBy =
          draftParentId && store.thread(draftParentId)
            ? draftParentId
            : undefined;

        const lineage = inheritedLinearLineage(store.threads, {
          workspaceId,
          worktreeId: worktreeId || null,
          startedBy,
          isContextFull: id =>
            ctx.threads.lastTurnStatus(id) === 'context-full',
        });

        // It keeps the settings it starts with, so changing them later in Settings only reaches new threads.
        threadId = store.createThread(
          workspaceId,
          title,
          modelId,
          worktreeId,
          placement,
          {
            ...threadOwnSettings(settings, modelId),
            // A thread in a worktree belongs to the worktree's project.
            ...(draftGroupId &&
              !worktreeId && {workspaceGroupId: draftGroupId}),
            // Drafted as a sub-thread: it's listed under its parent and links back to it.
            ...(startedBy && {startedBy}),
            ...(lineage?.issue && {issue: lineage.issue}),
            ...(lineage?.linearProgress && {
              linearProgress: lineage.linearProgress,
            }),
          },
        ).id;

        diagnostic('thread-created');
        ctx.threads.seedEmpty(threadId);
      }

      if (ctx.threads.busy(threadId))
        throw new Error('The agent is still working.');
      let saved: Attachment[];

      try {
        saved = saveAttachments(threadId, prepared);
      } catch (err) {
        if (created) {
          ctx.threads.discard(threadId);
          store.deleteThread(threadId);
        }

        throw err;
      }

      if (created) {
        // Only switch to the new thread if the user is still on the blank draft they sent from; don't yank them back if they navigated away while a worktree was being created.
        const stillOnDraft =
          store.activeWorkspaceId === workspaceId &&
          !store.activeThreadId &&
          store.draftWorktreeId === expectedDraftWorktreeId &&
          store.draftPlacement === placement &&
          store.draftParentId === draftParentId &&
          store.draftGroupId === expectedDraftGroupId;

        if (stillOnDraft) ctx.activate(workspaceId, threadId);
        else ctx.broadcastWorkspace();
      } else {
        await claim(threadId);
      }

      // A thread made empty (a new project's pinned one) is titled by its first message, as one made on send is.
      const untitled =
        !created &&
        !intent &&
        Boolean(text.trim()) &&
        store.thread(threadId)?.title === NEW_THREAD_TITLE &&
        !(await ctx.threads.peekEvents(threadId)).some(
          e => e.type === 'turn.started',
        );

      if (untitled) {
        store.updateThread(threadId, {title: titleFrom(text)});
        ctx.broadcastWorkspace();
      }

      // A git change waiting to run in the thread's place goes first; the message waits for it.
      const message = {
        text,
        attachments: saved,
        ...(intent ? {intent} : {}),
        ...userTyped(typed, intent),
      };

      if (ctx.gitQueue.holds(threadId)) {
        const queuedId = ctx.queue.add(threadId, {
          ...message,
          ...(created ? {telemetryIsNewThread: true} : {}),
        });

        if (queuedId) {
          ctx.trackMessageSent?.(threadId, {
            delivery: 'queue',
            intent,
            typed: Boolean(typed && !intent),
            isNewThread: created,
            hasAttachments: saved.length > 0,
          });
        }
      } else {
        await ctx.startTurn(threadId, message);
        ctx.trackMessageSent?.(threadId, {
          delivery: 'send',
          intent,
          typed: Boolean(typed && !intent),
          isNewThread: created,
          hasAttachments: saved.length > 0,
        });
      }

      if (!intent && ctx.bots?.ofThread(threadId)) {
        ctx.telemetry.track('bot_interacted', {action: 'message_sent'});
      }

      if (created && modelTitle) topicTracker.onRetitled(threadId, modelTitle);
      else if ((created || untitled) && text.trim())
        void retitle(threadId, text);
      else if (!created && text.trim())
        void topicTracker.onMessageSent(threadId, text, intent);

      return true;
    },

    async queueMessage({
      text,
      attachments,
      intent,
      mode: requestedMode,
      threadId: targetThreadId,
      typed,
    }) {
      const threadId = targetThreadId ?? store.activeThreadId;
      // Only a thread with a turn running has anything to wait for, so a blank one never queues.
      if (!threadId || !store.thread(threadId))
        throw new Error('There is no thread to queue the message in.');
      ctx.promptSuggestions.clear(threadId);
      const saved = saveAttachments(
        threadId,
        await prepareAttachments(attachments),
      );

      await claim(threadId);

      const id = ctx.queue.add(threadId, {
        text,
        attachments: saved,
        ...(intent ? {intent} : {}),
        ...userTyped(typed, intent),
      });

      // What a message sent mid-turn does is the user's choice; plain queueing is the add above. A bot's conversation is
      // a chat: what's sent goes to the bot at once, which answers it while it works. Callers can pass `mode` to force
      // queueing (e.g. "Ask agent to fix" / "Fix it") regardless of the user's mid-turn setting.
      const mode =
        requestedMode ??
        (ctx.bots.ofThread(threadId) ? 'steer' : settings.messageWhileRunning);

      if (id) {
        let delivery: 'queue' | 'steer' | 'interrupt' | 'send' = 'queue';

        if (mode === 'steer') {
          delivery = ctx.queue.steer(threadId, id);
        } else if (mode === 'interrupt') {
          if (ctx.threads.busy(threadId)) {
            ctx.telemetry.track('turn_steered', {mode: 'interrupt'});
          }

          delivery = ctx.queue.sendNow(threadId, id);
        }

        if (!(await ctx.queue.accepted(threadId, id)))
          throw new Error("Couldn't save the message, so it wasn't sent.");

        ctx.trackMessageSent?.(threadId, {
          delivery,
          intent,
          typed: Boolean(typed && !intent),
          hasAttachments: saved.length > 0,
        });
      }
    },

    queuedMessage(threadId, id, action) {
      if (!store.thread(threadId)) throw new Error('Thread not found.');
      if (action === 'send') {
        if (ctx.threads.busy(threadId)) {
          ctx.telemetry.track('turn_steered', {mode: 'interrupt'});
        }

        ctx.queue.sendNow(threadId, id);
      } else if (action === 'steer') ctx.queue.steer(threadId, id);
      else if (action === 'unsteer') ctx.queue.unsteer(threadId, id);
      else ctx.queue.remove(threadId, id);
    },

    setBotQueuePaused(threadId, paused) {
      if (!store.thread(threadId)) throw new Error('Thread not found.');
      ctx.queue.setBotQueuePaused(threadId, paused);
    },

    setThreadActivity(threadId, {composing}) {
      if (!store.thread(threadId)) return;
      ctx.queue.setComposing(threadId, composing);
    },

    async askBtw(threadId, question) {
      const meta = store.thread(threadId);
      if (!meta) throw new Error('Thread not found.');
      const config = settings.modelFor(meta.modelId);
      if (!config)
        throw new Error('No models are enabled. Add one in Settings.');
      const conn = settings.connection(config.id);
      if (!conn) throw new Error('Model connection not found.');

      btwRuns.get(threadId)?.abort();
      const ac = new AbortController();
      btwRuns.set(threadId, ac);
      const id = randomUUID();

      const bot = ctx.bots.ofThread(threadId);
      const resolved = resolveModel(
        minimalReasoning(conn.config),
        conn.keys,
        conn.env,
        {oneShot: true},
        {
          feature: 'btw',
          threadId,
          workspaceId: meta.workspaceId,
          ...(bot ? {botId: bot.id} : {}),
        },
      );

      const history = await ctx.threads.peekHistory(threadId);

      ctx.trackMessageSent?.(threadId, {
        delivery: 'btw',
        typed: true,
      });

      // Yield a microtask before streaming so the caller receives the returned `id` before any `btwEvent` arrives.
      queueMicrotask(() => {
        if (ac.signal.aborted) return;
        void streamBtwAnswer({
          model: resolved.model,
          providerOptions: resolved.providerOptions,
          harness: resolved.modelHarness,
          cacheKey: threadId,
          history,
          question,
          readAttachment: attachmentReader(store.attachmentsDir(threadId)),
          maxImages: settings.maxImages,
          modelInputs: modelInputs(ctx.catalog, config),
          abortSignal: ac.signal,
          onDelta: text => {
            if (ac.signal.aborted) return;
            ctx.events.push('btwEvent', {threadId, id, type: 'delta', text});
          },
        })
          .then(() => {
            if (ac.signal.aborted) return;
            ctx.events.push('btwEvent', {threadId, id, type: 'done'});
          })
          .catch((err: unknown) => {
            if (ac.signal.aborted) return;
            const message =
              err instanceof Error ? err.message : 'Could not answer question.';

            ctx.events.push('btwEvent', {threadId, id, type: 'error', message});
          })
          .finally(() => {
            if (btwRuns.get(threadId) === ac) btwRuns.delete(threadId);
          });
      });

      return id;
    },

    cancelBtw(threadId) {
      const ac = btwRuns.get(threadId);
      if (!ac) return;
      btwRuns.delete(threadId);
      ac.abort();
    },

    async sendToThread(threadId, msg) {
      if (msg.type === 'session.message')
        throw new Error('Messages are sent with messageThread.');
      if (!store.thread(threadId)) throw new Error('Thread not found.');

      if (msg.type === 'approval.respond') {
        ctx.telemetry.track('approval_responded', {
          decision:
            msg.decision === 'reject'
              ? 'deny'
              : msg.remember?.length
                ? 'always'
                : 'approve',
          tool_name: ctx.approvalToolName(msg.requestId),
        });
      } else if (msg.type === 'session.cancel' && ctx.threads.busy(threadId)) {
        ctx.telemetry.track('turn_steered', {mode: 'cancel'});
      }

      await ctx.tell(threadId, msg);
    },

    async messageThread(threadId, {text, attachments, intent, typed, source}) {
      const prepared = await prepareAttachments(attachments);
      if (!store.thread(threadId)) throw new Error('Thread not found.');
      if (ctx.threads.busy(threadId))
        throw new Error('The agent is still working.');
      const message = {
        text,
        attachments: saveAttachments(threadId, prepared),
        ...(intent ? {intent} : {}),
        ...userTyped(typed, intent),
        ...(source ? {telemetrySource: source} : {}),
      };

      await claim(threadId);

      if (ctx.gitQueue.holds(threadId)) {
        const queuedId = ctx.queue.add(threadId, message);

        if (queuedId) {
          ctx.trackMessageSent?.(threadId, {
            delivery: 'queue',
            intent,
            typed: Boolean(typed && !intent),
            explicitSource: source,
            hasAttachments: message.attachments.length > 0,
          });
        }
      } else {
        await ctx.startTurn(threadId, message);
        ctx.trackMessageSent?.(threadId, {
          delivery: 'send',
          intent,
          typed: Boolean(typed && !intent),
          explicitSource: source,
          hasAttachments: message.attachments.length > 0,
        });
      }

      if (!intent && ctx.bots?.ofThread(threadId)) {
        ctx.telemetry.track('bot_interacted', {action: 'message_sent'});
      }

      return true;
    },

    async startThread({
      workspaceId,
      id,
      text,
      attachments,
      model,
      effort,
      policy,
      contextLimit,
      unattended,
      maxSteps,
      autoTitle,
      observeOnFinish,
    }) {
      if (!store.workspace(workspaceId)) throw new Error('Project not found.');
      if (ctx.bots.ofWorkspace(workspaceId))
        throw new Error('A bot has just the one conversation.');
      if (id && store.thread(id))
        throw new Error('That thread already exists.');
      const prepared = await prepareAttachments(attachments);
      const placement = ctx.defaultPlacementFor
        ? ctx.defaultPlacementFor(workspaceId)
        : ctx.env.cloudOnly
          ? 'cloud'
          : 'local';

      ctx.runtime(workspaceId, null, [], undefined, placement);
      // The app's model, effort and context window unless asked for others, checked as a thread the agent starts is.
      const choice =
        model || effort || contextLimit !== undefined
          ? chooseModel(
              settings,
              undefined,
              {model, effort, contextLimit},
              settings.modelFor(null)?.id,
            )
          : undefined;

      const modelId = choice?.model.id ?? settings.modelFor(null)?.id;
      const threadId = store.createThread(
        workspaceId,
        text,
        modelId,
        undefined,
        placement,
        {
          ...threadOwnSettings(settings, modelId),
          ...(choice && {
            effort: choice.effort,
            contextLimit: choice.contextLimit,
          }),
          ...(policy && {policy}),
          ...(unattended && {unattended}),
          ...(id && {id}),
          source: 'cli',
        },
      ).id;

      let saved: Attachment[];

      try {
        saved = saveAttachments(threadId, prepared);
      } catch (err) {
        ctx.threads.discard(threadId);
        store.deleteThread(threadId);
        throw err;
      }

      ctx.broadcastWorkspace();
      const firstTurn =
        maxSteps !== undefined || observeOnFinish !== undefined
          ? {maxSteps, observeOnFinish}
          : undefined;

      const message = {
        text,
        attachments: saved,
        firstTurn,
        telemetrySource: 'cli' as const,
        telemetryIsNewThread: true,
      };

      if (ctx.gitQueue.holds(threadId)) {
        const queuedId = ctx.queue.add(threadId, message);

        if (queuedId) {
          ctx.trackMessageSent?.(threadId, {
            delivery: 'queue',
            explicitSource: 'cli',
            isNewThread: true,
            hasAttachments: saved.length > 0,
          });
        }
      } else {
        await ctx.startTurn(threadId, message);
        ctx.trackMessageSent?.(threadId, {
          delivery: 'send',
          explicitSource: 'cli',
          isNewThread: true,
          hasAttachments: saved.length > 0,
        });
      }

      if (autoTitle !== false && text.trim()) void retitle(threadId, text);

      return threadId;
    },

    markThreadsRead(ids, read) {
      // One write for the lot, and nothing to tell the windows when none changed.
      // Read clears a failed turn's flag with it; marking unread again just makes it news.
      const patch = read ? {unread: false, failed: undefined} : {unread: true};
      if (store.updateThreads(ids, patch)) ctx.broadcastWorkspace();
    },

    getThreadContext(threadId) {
      return threadContext(ctx, threadId);
    },

    getCodeGuide(threadId, callId) {
      if (!store.thread(threadId)) throw new Error('Thread not found.');

      return readCodeGuide(store.attachmentsDir(threadId), callId);
    },

    async listWorkspaceArtifacts(workspaceId, except) {
      const threads = store.threads
        .filter(
          t =>
            t.workspaceId === workspaceId && !t.archivedAt && t.id !== except,
        )
        .toSorted((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, RECENT_THREADS);

      const perThread = await Promise.all(
        threads.map(async t => {
          try {
            return artifactsIn(await ctx.threads.peekEvents(t.id)).map(a => ({
              ...a,
              threadId: t.id,
              threadTitle: t.title,
              updatedAt: t.updatedAt,
            }));
          } catch {
            // A thread whose file can't be read just has nothing to list.
            return [];
          }
        }),
      );

      return perThread.flat();
    },

    getAgentTranscript(threadId, agentId) {
      if (!store.thread(threadId)) throw new Error('Thread not found.');
      const record = store.agentStore(threadId).load(agentId);
      if (!record) return null;
      // A record still marked running belongs to a turn that's no longer going: the app stopped while it worked.
      const live = ctx.threads.status(threadId) !== 'idle';
      const status =
        record.status === 'running' && !live ? 'interrupted' : record.status;

      const {id, agent, description, task, events, usage} = record;

      return {agentId: id, agent, description, task, status, events, usage};
    },

    async getGitState(threadId, paths) {
      return shareGitRead(`state:${threadId}:${paths.join('\0')}`, () =>
        threadGit(threadId).state(paths),
      );
    },

    async commitChanges(threadId, paths, message, choice = 'own') {
      return threadGit(threadId).commit(paths, message, choice);
    },

    async getSharedChanges(threadId, paths) {
      return threadGit(threadId).shared(paths);
    },

    async stageForAgent(threadId, paths, choice, others) {
      return threadGit(threadId).stage(paths, choice, others);
    },

    async pushChanges(at, paths) {
      return threadGit(at).push(paths);
    },

    async pullChanges(at, paths) {
      return threadGit(at).pull(paths);
    },

    async discardChanges(at, paths, stage) {
      return threadGit(at).discard(paths, stage);
    },

    async getBranchLog(at, base, prTarget) {
      return shareGitRead(
        `branchLog:${atKey(at)}:${base ?? ''}:${prTarget ?? ''}`,
        () => threadGit(at).branchLog(base ?? undefined, prTarget ?? undefined),
      );
    },

    async getStagedChanges(at, paths) {
      return shareGitRead(
        `staged:${atKey(at)}:${paths?.join('\0') ?? ''}`,
        () => threadGit(at).staged(paths),
      );
    },

    async getUnstagedChanges(at, paths) {
      return shareGitRead(
        `unstaged:${atKey(at)}:${paths?.join('\0') ?? ''}`,
        () => threadGit(at).unstaged(paths),
      );
    },

    async stagePaths(at, paths) {
      return threadGit(at).stagePaths(paths);
    },

    async unstagePaths(at, paths) {
      return threadGit(at).unstagePaths(paths);
    },

    async watchCheckout(at) {
      // The folders threadGit works in; a cloud thread's are on its machine, so there's nothing here to watch.
      const meta = typeof at === 'string' ? store.thread(at) : undefined;
      let folders: {name: string; path: string}[] = [];

      if (typeof at !== 'string') {
        const project = store.workspace(at.workspaceId);
        const hasWorktree =
          !at.worktreeId ||
          Boolean(project?.worktrees?.some(w => w.id === at.worktreeId));

        if (project && hasWorktree) folders = store.checkoutMounts(at);
      } else if (meta) {
        folders = store.mounts(meta.workspaceId, at);
      }

      await ctx.checkoutWatch.start(
        folders.map(f => ({name: f.name, abs: f.path})),
      );
    },

    unwatchCheckout() {
      ctx.checkoutWatch.stop();
    },

    async getBranchPr(at) {
      const key =
        typeof at === 'string'
          ? at
          : `${at.workspaceId}:${at.worktreeId ?? ''}:${at.placement ?? ''}`;

      const pr = await shareGitRead(`branchPr:${key}`, () =>
        threadGit(at).branchPr(),
      );

      if (pr && typeof at === 'string')
        void ctx.linearTriggers.threadPr(at, pr);

      return pr;
    },

    async postPrReview(at, input) {
      return threadGit(at).postPrReview(input);
    },

    async commitStaged(at, message) {
      if (typeof at !== 'string') return threadGit(at).commitStaged(message);
      const tracker = ctx.commitAttributionFor(at);
      const trailers = tracker.trailers();
      const finalMessage = trailers
        ? appendCommitTrailers(
            message,
            trailers.selfLabel,
            trailers.assistedLabels,
          )
        : message;

      await threadGit(at).commitStaged(finalMessage);
      tracker.clear();
    },

    async getFileDiff(at, path, stage, base) {
      // Only a thread has changes of its own to show apart from the checkout's.
      if (!stage && typeof at !== 'string')
        throw new Error('A checkout with no thread needs a stage.');

      return threadGit(at).diff(path, stage, base);
    },

    async getFileDiffs(at, paths, scope) {
      if (!scope && typeof at !== 'string')
        throw new Error('A checkout with no thread needs a scope.');

      return threadGit(at).diffs(paths, scope);
    },

    async attachmentPreview(threadId, id) {
      if (!store.thread(threadId)) return null;

      return attachmentPreview(
        store.attachmentsDir(threadId),
        id,
        ctx.env.images,
      );
    },

    async attachmentImage(threadId, id) {
      if (!store.thread(threadId)) return null;

      return attachmentImage(
        store.attachmentsDir(threadId),
        id,
        ctx.env.images,
      );
    },

    async openAttachment(threadId, id) {
      if (!store.thread(threadId)) return;
      await openAttachment(
        store.attachmentsDir(threadId),
        id,
        requireDesktop(ctx.env),
      );
    },

    stagePendingPage(html) {
      return ctx.previewStage.page(html);
    },

    stagePendingFile(name, data) {
      return ctx.previewStage.file(name, data);
    },

    saveImage(name, data) {
      return saveImage(name, data, ctx.env.homeDir, requireDesktop(ctx.env));
    },

    async attachmentText(threadId, id) {
      if (!store.thread(threadId)) return null;

      return attachmentText(store.attachmentsDir(threadId), id);
    },
  };

  /**
   * The mark of a message the user wrote in the composer, which only the composer sets. One sent for an intent (a
   * commit, a resume) is the app's own prompt whatever the client says.
   */
  function userTyped(typed: true | undefined, intent: unknown): {typed?: true} {
    return typed && !intent ? {typed: true} : {};
  }

  /**
   * A title and a branch name for a new thread and its worktree, written by the small model in one call.
   * Best effort within a few seconds: both null (so the first words of the message are used) on any failure.
   */
  async function suggestNames(
    message: string,
    workspaceId: string,
  ): Promise<{title: string | null; slug: string | null}> {
    const none = {title: null, slug: null};
    if (!message.trim()) return none;

    try {
      const small = smallThreadModel(ctx, undefined, workspaceId);
      if (!small) return none;

      return await generateThreadNames({
        model: small.model,
        providerOptions: small.providerOptions,
        message,
        branch: true,
        abortSignal: AbortSignal.timeout(NAMES_TIMEOUT_MS),
      });
    } catch (err) {
      console.error('Thread names error:', err);

      return none;
    }
  }

  /**
   * Replaces a new thread's title, its first message cut short, with one a small model writes.
   * Best effort: on any failure the thread keeps the title it has.
   */
  async function retitle(threadId: string, message: string): Promise<void> {
    const before = store.thread(threadId)?.title;

    try {
      // The small model the user picked, else the thread provider's own small model.
      const small = smallThreadModel(ctx, threadId);
      if (!small) return;
      const {model, providerOptions} = small;

      const title = await generateThreadTitle({
        model,
        providerOptions,
        message,
      });

      // The user may have renamed or deleted the thread while the model worked.
      store.refresh();
      const meta = store.thread(threadId);
      if (!title || !meta || meta.title !== before) return;
      store.updateThread(threadId, {title});
      topicTracker.onRetitled(threadId, title);
      ctx.broadcastWorkspace();
    } catch (err) {
      console.error('Thread title error:', err);
    }
  }

  /** Reads and downscales what was attached; resolves at once when nothing was. */
  async function prepareAttachments(
    inputs: AttachmentInput[],
  ): Promise<PreparedAttachment[]> {
    return inputs.length
      ? Promise.all(
          inputs.map(a =>
            prepareAttachment(a, ctx.env.images, !ctx.env.cloudOnly),
          ),
        )
      : [];
  }

  function saveAttachments(
    threadId: string,
    prepared: PreparedAttachment[],
  ): Attachment[] {
    const dir = store.attachmentsDir(threadId);

    return prepared.map(a => writeAttachment(dir, a));
  }

  /** The threads working in the checkout, archived ones aside; with a thread, the others there. */
  async function otherThreads(at: Checkout): Promise<OtherThread[]> {
    const here = typeof at === 'string' ? store.thread(at) : at;
    if (!here) throw new Error('Thread not found.');
    const sameCheckout = (t: ThreadMeta) =>
      t.id !== at &&
      !t.archivedAt &&
      t.workspaceId === here.workspaceId &&
      t.worktreeId === here.worktreeId;

    return Promise.all(
      store.threads.filter(sameCheckout).map(async t => ({
        id: t.id,
        title: t.title,
        edits: await ctx.threads.peekEdits(t.id),
      })),
    );
  }

  /**
   * The thread's git: in its cloud box for a cloud thread, else in the checkout it shares with other threads. A checkout
   * no thread works in yet has done nothing of its own.
   */
  function threadGit(at: Checkout): ThreadGit {
    if (typeof at !== 'string') {
      if (ctx.env.cloudOnly || at.placement === 'cloud')
        return new CloudThreadGit(
          ctx.cloud.sandbox(at.workspaceId, null),
          {
            locks: ctx.gitLocks,
            workspaceId: at.workspaceId,
          },
          () => ctx.cloud.gitToken,
        );

      return new LocalThreadGit({
        folders: store.checkoutMounts(at),
        events: () => [],
        others: () => otherThreads(at),
        locks: ctx.gitLocks,
      });
    }

    const threadId = at;
    const meta = store.thread(threadId);
    if (!meta || !store.workspace(meta.workspaceId))
      throw new Error('Thread not found.');
    if (ctx.isCloudThread(threadId))
      return new CloudThreadGit(
        ctx.cloud.sandbox(meta.workspaceId, threadId),
        {
          locks: ctx.gitLocks,
          workspaceId: meta.workspaceId,
        },
        () => ctx.cloud.gitToken,
      );

    return new LocalThreadGit({
      folders: store.mounts(meta.workspaceId, threadId),
      events: () => ctx.threads.peekEvents(threadId),
      others: () => otherThreads(threadId),
      locks: ctx.gitLocks,
    });
  }
}

/** What the thread's Context page shows: what its model is sent, with prices. */
export async function threadContext(
  ctx: AppContext,
  threadId: string,
): Promise<ThreadContext> {
  if (!ctx.store.thread(threadId)) throw new Error('Thread not found.');
  const context = await ctx.threads.context(threadId);
  const models = new Set(
    context.memory.flat().flatMap(c => (c.model ? [c.model] : [])),
  );

  const memoryPricing = Object.fromEntries(
    [...models].map(id => [id, ctx.modelPricing(id)]),
  );

  return {...context, pricing: ctx.pricing(threadId), memoryPricing};
}

/** Turns can run for minutes, so the IPC call doesn't wait for them; progress arrives as events. */
function run(turn: Promise<void>): void {
  turn.catch((err: Error) => console.error('Session error:', err));
}
