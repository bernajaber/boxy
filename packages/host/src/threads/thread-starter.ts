import {randomUUID} from 'node:crypto';

import type {ScheduleCall, ThreadPlan, ThreadStarterHost} from '@n8n-werk/core';
import type {ProposalChange, ThreadPlace} from '@n8n-werk/protocol';
import {threadMessageText} from '@n8n-werk/protocol/host-api/bots';
import {answerSummary, runDigest} from '@n8n-werk/protocol/host-api/run-digest';
import {
  describeSchedule,
  resolveSchedule,
} from '@n8n-werk/protocol/host-api/schedule';
import type {ThreadRoutine} from '@n8n-werk/protocol/host-api/thread-routines';

import type {AppContext} from '../app-context';
import {formatQueuedBotItem} from '../bots/bot-guidance';
import {isBotWork} from '../full-access-gate';
import {projectsEnabled, requireProjects} from '../issues/projects-flag';
import {requireRoots} from '../worktrees/place-machine';
import {
  groupOfThread,
  groupsOf,
  membership,
  resolveGroup,
} from '../worktrees/thread-move';
import {
  beginWorktreeSetup,
  worktreePlaces,
} from '../worktrees/worktree-service';
import * as wt from '../worktrees/worktrees';
import {expandWithSubthreads} from './sidebar-order';
import {chooseModel, threadOwnSettings} from './thread-defaults';

/** How much of a thread's last answer `check` gives the agent about one thread. */
const ANSWER_CHARS = 4000;

/** How many of the user's threads `list` names, most recently active first. */
const LIST_LIMIT = 30;

/**
 * Lets the agent in one thread start others: a thread in a place the user picks on the card (this thread's own by
 * default), on this thread's model, whose first turn starts without opening it. Threads started in the same place,
 * by a bot, or from a board card remember which one started them; other threads started in another worktree or place
 * run detached. The agent may also ask for a new worktree for it, on this computer, which is made only once the user
 * approves, right before the thread starts there.
 */
export function threadStarterHost(
  ctx: AppContext,
  parentId: string,
): ThreadStarterHost {
  const {store} = ctx;
  const {exclusive, machineFor} = worktreePlaces(ctx);

  /** The branch a new worktree for a thread in `workspaceId` is cut from (or null for an existing branch), checked against the project's repositories. */
  async function baseFor(
    workspaceId: string,
    branch: string,
    from: string | undefined,
    existing: boolean,
    placement: 'local' | 'cloud',
  ): Promise<string | null> {
    const m = machineFor(workspaceId, placement);
    const roots = await requireRoots(m);
    const first = roots[0]!;
    const {g} = m;

    if (existing) {
      const known =
        (await g.branchExists(first, branch)) ||
        (await g.remoteBranchExists(first, branch));

      if (!known) throw new Error(`There's no branch called ${branch}.`);

      return null;
    }

    if (await g.branchExists(first, branch))
      throw new Error(
        `There's a branch called ${branch} already. Pass existing: true to open it in a new worktree, pick another name, or start the thread in an existing place.`,
      );

    if (from) {
      if (
        !(await g.branchExists(first, from)) &&
        !(await g.remoteBranchExists(first, from))
      )
        throw new Error(`There's no branch called ${from}.`);

      return from;
    }

    // New worktrees start from origin/<default> unless the caller asked for a specific base.
    const def = await g.defaultBranch(first);
    const remoteDef = def ? `origin/${def}` : null;
    const base =
      remoteDef && (await g.remoteBranchExists(first, remoteDef))
        ? remoteDef
        : (def ?? (await g.currentBranch(first)));

    if (!base) throw new Error('That project has no commits to branch from.');

    return base;
  }

  /** Makes the approved new worktree, under the project's git lock so handoffs side by side take turns. */
  async function makeWorktree(
    workspaceId: string,
    {
      branch,
      base,
      existing,
    }: {branch: string; base: string | null; existing?: boolean},
    placement: 'local' | 'cloud',
    source: 'agent' | 'bot',
  ) {
    const made = await exclusive(
      workspaceId,
      placement,
      async () => {
        const m = machineFor(workspaceId, placement);
        const roots = await requireRoots(m);
        const id = randomUUID();

        if (!existing && (!base || base.startsWith('origin/'))) {
          await wt.fetchDefaultBranches(roots, m.g);
        }

        const repos = existing
          ? await wt.existingBranchWorktrees(
              roots,
              m.placeFor(id, branch),
              branch,
              m.g,
              m.copy,
            )
          : await wt.createWorktrees(
              roots,
              m.placeFor(id, branch),
              branch,
              base ?? undefined,
              m.g,
              m.copy,
              {preferRemoteDefault: true},
            );

        store.addWorktree(
          workspaceId,
          {
            id,
            createdAt: Date.now(),
            repos,
            ...(placement === 'cloud' && {placement: 'cloud' as const}),
          },
          source,
        );

        const runSetup = beginWorktreeSetup(ctx, {
          workspaceId,
          worktreeId: id,
          placement,
        });

        return {id, repos, runSetup};
      },
      true,
    );

    await made.runSetup();

    return {id: made.id, repos: made.repos};
  }

  /** A bot's place holds its one conversation and nothing else, so no thread starts there. */
  const isBotPlace = (workspaceId: string) =>
    Boolean(ctx.bots.ofWorkspace(workspaceId));

  const places = (): ThreadPlace[] => {
    const cloudReady = ctx.placements().includes('cloud');

    // The projects as clients see them: worktrees with their names and what's wrong with them.
    return store.workspaces
      .filter(p => !isBotPlace(p.id))
      .map(p => store.toPublicWorkspace(p))
      .flatMap(p => {
        // The main checkout goes by its repository's default branch, e.g. "main"; a project outside git by its folder.
        const branch = p.sources.find(s => s.repo?.defaultBranch)?.repo
          ?.defaultBranch;

        const main = (placement: 'local' | 'cloud'): ThreadPlace => ({
          workspaceId: p.id,
          workspaceName: p.name,
          worktreeId: null,
          placement,
          name: branch ?? 'Project folder',
        });

        const worktrees = (placement: 'local' | 'cloud'): ThreadPlace[] =>
          p.worktrees
            .filter(w => w.placement === placement && !w.problem)
            .map(w => ({
              workspaceId: p.id,
              workspaceName: p.name,
              worktreeId: w.id,
              placement,
              name: w.name,
            }));

        const hasCloud =
          cloudReady &&
          (p.cloud?.state === 'ready' ||
            (Boolean(ctx.env.cloudOnly) &&
              p.sources.some(s => s.kind === 'repo')));

        return [
          ...(ctx.env.cloudOnly ? [] : [main('local'), ...worktrees('local')]),
          ...(hasCloud ? [main('cloud'), ...worktrees('cloud')] : []),
        ];
      });
  };

  const own = () => store.thread(parentId);

  const children = () =>
    store.threads
      .filter(t => t.startedBy === parentId)
      .sort((a, b) => a.createdAt - b.createdAt);

  const describe = async (threadId: string, full: boolean): Promise<string> => {
    const t = store.thread(threadId)!;
    const status = ctx.threads.status(threadId);
    const digest = runDigest(await ctx.threads.peekEvents(threadId));
    const state =
      status === 'running'
        ? 'working'
        : status === 'waiting'
          ? `waiting on the user (${digest.pending.length || 1} to answer)`
          : digest.status === 'failed'
            ? `failed${digest.error ? `: ${digest.error}` : ''}`
            : digest.status === 'cancelled'
              ? 'stopped'
              : digest.status === 'interrupted'
                ? 'cut off when the app closed'
                : 'finished';

    const head = `- ${t.title} (id ${t.id}): ${state}${t.archivedAt ? ', archived' : ''}`;
    if (!digest.answer) return head;
    if (!full) return `${head}. Last wrote: ${answerSummary(digest.answer)}`;
    const answer =
      digest.answer.length > ANSWER_CHARS
        ? `${digest.answer.slice(0, ANSWER_CHARS)}…`
        : digest.answer;

    return `${head}\n\nWhat it last wrote:\n${answer}`;
  };

  /** The thread a schedule call is about: this one by default. A bot's conversation keeps its routines in werk_bots. */
  const scheduleTarget = (threadId?: string) => {
    const id = threadId?.trim() || parentId;
    const t = store.thread(id);
    const self = ctx.bots.ofThread(parentId);
    if (!t || (t.privateTo && t.privateTo !== self?.id))
      throw new Error(
        `There is no thread with id ${id}. List them with action list.`,
      );

    if (ctx.bots.ofThread(id))
      throw new Error(
        id === parentId
          ? "This is a bot's conversation: its schedules are its routines. Add or change one with werk_bots (action update, routines)."
          : "That is a bot's conversation: its schedules are its routines, which werk_bots changes.",
      );

    return t;
  };

  /** A thread to add a schedule to: not an archived one, whose schedules are paused. */
  const addTarget = (threadId?: string) => {
    const t = scheduleTarget(threadId);
    if (t.archivedAt)
      throw new Error(
        'That thread is archived, so its schedules are paused. Ask the user to unarchive it first.',
      );

    return t;
  };

  const findRoutine = (threadId: string, id: string): ThreadRoutine => {
    const r = ctx.threadRoutines.list(threadId).find(x => x.id === id);
    if (!r)
      throw new Error(
        `That thread has no schedule with id ${id}. List them with action schedules.`,
      );

    return r;
  };

  return {
    async plan({
      title,
      prompt,
      project,
      branch,
      from,
      existing,
      inProject,
      model: modelName,
      effort: effortName,
      contextLimit: limit,
    }): Promise<ThreadPlan> {
      const parent = own();
      if (!parent) throw new Error('This thread is gone.');
      // This thread's model, effort and context window, unless the agent asked for others. A bot answers on a quick
      // model; the work it hands off (code, long research) gets the default one.
      const bot = ctx.bots.ofThread(parentId);
      const choice = chooseModel(
        ctx.settings,
        bot ? undefined : parent,
        {model: modelName, effort: effortName, contextLimit: limit},
        bot ? null : parent.modelId,
      );

      const runsOn = {
        modelId: choice.model.id,
        modelName: choice.model.name,
        ...(choice.effort && {effort: choice.effort}),
        contextLimit: choice.contextLimit,
      };

      const all = places();
      if (!all.length)
        throw new Error('There is nowhere to run a new thread on this host.');

      const named = project?.trim().toLowerCase();
      const projects = store.workspaces.filter(p => !isBotPlace(p.id));
      const names = projects.map(p => p.name).join(', ');
      // A bot names one of the user's projects: its own place keeps only its conversation.
      if (!named && isBotPlace(parent.workspaceId))
        throw new Error(
          `Name the project to start it in. Projects: ${names || 'none yet'}.`,
        );

      const workspaceId = named
        ? projects.find(p => p.id === project || p.name.toLowerCase() === named)
            ?.id
        : parent.workspaceId;

      if (!workspaceId)
        throw new Error(
          `There is no workspace called ${project}. Workspaces: ${names}.`,
        );

      const {placement} = parent;
      // Where this thread works, when the new one goes to the same project; else that project's main checkout.
      const place =
        all.find(
          p =>
            p.workspaceId === workspaceId &&
            workspaceId === parent.workspaceId &&
            p.placement === placement &&
            p.worktreeId === parent.worktreeId,
        ) ??
        all.find(p => p.workspaceId === workspaceId && p.worktreeId === null) ??
        all.find(p => p.workspaceId === workspaceId);

      if (!place)
        throw new Error(
          'That workspace has nowhere to run a thread right now.',
        );

      // The project the child would be in, for the card and for start(): its worktree's when it starts in one, else
      // the one asked for, else (in this workspace, and not from a bot) the one this thread is in.
      if (inProject !== undefined) requireProjects(ctx);
      const workspace = store.workspace(workspaceId);
      let dest: ReturnType<typeof groupOfThread> | undefined;

      if (workspace && projectsEnabled(ctx)) {
        const groups = groupsOf(workspace);
        const asked =
          inProject === undefined ? undefined : resolveGroup(groups, inProject);

        const held =
          !branch && place.worktreeId
            ? membership(groups, place.worktreeId)
            : undefined;

        if (held && asked && held.id !== asked.id)
          throw new Error(
            `Without branch it starts in this thread's worktree, which is in ${held.name}. Pass branch to start it in a new worktree in ${asked.name}, or omit in_project.`,
          );
        dest =
          held ??
          asked ??
          (!bot && workspaceId === parent.workspaceId
            ? groupOfThread(workspace, parent)
            : groups[0]);
      }

      const inGroup = {
        ...(dest && {groupId: dest.id}),
        ...(dest &&
          dest.id !== 'default' && {groupName: dest.name.slice(0, 200)}),
      };

      if (branch) {
        const targetPlacement = ctx.env.cloudOnly ? 'cloud' : place.placement;
        const main =
          all.find(
            p =>
              p.workspaceId === workspaceId &&
              p.worktreeId === null &&
              p.placement === targetPlacement,
          ) ??
          all.find(p => p.workspaceId === workspaceId && p.worktreeId === null);

        if (!main)
          throw new Error(
            "This workspace can't create a new worktree here. Leave out branch.",
          );

        return {
          threadId: randomUUID(),
          title,
          prompt,
          workspaceId,
          worktreeId: null,
          placement: main.placement,
          places: all,
          ...inGroup,
          newWorktree: {
            branch,
            base: await baseFor(
              workspaceId,
              branch,
              from,
              Boolean(existing),
              main.placement,
            ),
            ...(existing && {existing: true}),
          },
          ...runsOn,
        };
      }

      return {
        threadId: randomUUID(),
        title,
        prompt,
        workspaceId: place.workspaceId,
        worktreeId: place.worktreeId,
        placement: place.placement,
        places: all,
        ...inGroup,
        ...runsOn,
      };
    },

    async start(p): Promise<string> {
      const parent = own();
      if (!parent) throw new Error('This thread is gone.');
      if (store.thread(p.threadId))
        throw new Error('That thread has already been started.');

      const worktreePlacement =
        p.placement ?? (ctx.env.cloudOnly ? 'cloud' : 'local');

      const place = places().find(
        x =>
          x.workspaceId === p.workspaceId &&
          (p.newWorktree
            ? x.worktreeId === null && x.placement === worktreePlacement
            : x.worktreeId === p.worktreeId && x.placement === p.placement),
      );

      if (!place)
        throw new Error(
          `${p.worktreeId ? 'That worktree' : 'That project'} isn't there anymore.`,
        );

      // The model planned for it, if it's still enabled; else, as proposals from older builds, this thread's. A bot
      // answers on a quick model; the work it hands off (code, long research) gets the default one.
      const bot = ctx.bots.ofThread(parentId);
      const planned = p.modelId ? ctx.settings.model(p.modelId) : undefined;
      if (p.modelId && !planned)
        throw new Error(
          `${p.modelName ?? p.modelId} isn't enabled anymore. Ask again with another model.`,
        );
      const model =
        planned ?? ctx.settings.modelFor(bot ? null : parent.modelId);

      if (!model) throw new Error('There is no model to run it on.');
      // Throws, saying why, when the project has no folder or the model has no key.
      ctx.runtime(p.workspaceId, null);

      const made = p.newWorktree
        ? await makeWorktree(
            p.workspaceId,
            p.newWorktree,
            place.placement,
            isBotWork(ctx, parentId) ? 'bot' : 'agent',
          )
        : null;

      // Made just for this thread and still empty, so it goes again when the thread can't start.
      const unmake = async () => {
        if (!made) return;
        const m = machineFor(p.workspaceId, place.placement);
        await ctx.mcp?.closeWorktree?.(p.workspaceId, made.id);
        store.removeWorktree(p.workspaceId, made.id);
        await wt
          .removeWorktrees(
            made.repos,
            {deleteBranch: !p.newWorktree?.existing, force: true},
            m.g,
          )
          .catch(() => {});
      };

      const childWorktreeId = made?.id ?? p.worktreeId ?? null;
      const samePlace =
        p.workspaceId === parent.workspaceId &&
        childWorktreeId === (parent.worktreeId ?? null) &&
        place.placement === (parent.placement ?? 'local');

      const fromBoardCard = Boolean(
        parent.board && !parent.privateTo && !parent.reviewOf,
      );

      const linked = Boolean(bot) || samePlace || fromBoardCard;

      // The project a child with a new worktree or none joins: the one the card named. Read now, after Git, so one
      // deleted meanwhile leaves the child in No project. One in an existing worktree stays in that worktree's project.
      const workspace = store.workspace(p.workspaceId);
      let joins: ReturnType<typeof groupOfThread> | undefined;
      let groupGone = false;

      if (workspace && projectsEnabled(ctx) && !p.worktreeId) {
        const groups = groupsOf(workspace);
        joins = groups.find(g => g.id === p.groupId);
        groupGone = p.groupId !== undefined && !joins;
        // None on the proposal was none on the card: No project, said outright, so the store doesn't pass on this
        // thread's own.
        joins ??= groups[0];
      }

      let threadId: string | null = null;

      try {
        if (!own()) throw new Error('This thread is gone.');

        if (joins && joins.id !== 'default' && made)
          store.moveWorktreesToGroup(p.workspaceId, joins.id, [made.id]);

        const thread = store.createThread(
          p.workspaceId,
          p.title,
          model.id,
          childWorktreeId ?? undefined,
          p.placement,
          // A thread started by another runs with its parent's access, except a bot's thread that shows in a project:
          // that one belongs to the project, so it takes the app's default permissions rather than the bot's.
          {
            ...threadOwnSettings(
              ctx.settings,
              model.id,
              bot && !p.private ? undefined : parent,
            ),
            // The effort and context window planned for it, which already default to this thread's.
            ...(p.modelId && {
              effort: p.effort,
              ...(p.contextLimit && {
                contextLimit: Math.min(p.contextLimit, model.contextWindow),
              }),
            }),
            id: p.threadId,
            source: isBotWork(ctx, parentId) ? 'bot' : 'agent',
            ...(linked && {startedBy: parentId}),
            ...(joins && !made && {workspaceGroupId: joins.id}),
            ...(isBotWork(ctx, parentId) && {fromBot: true}),
            // A bot's thread for its own use stays out of the user's lists; one they asked for shows like theirs.
            ...(bot &&
              p.private && {
                privateTo: bot.id,
                policy: bot.policy,
                mcpServers: [...bot.mcpServers],
              }),
          },
        );

        threadId = thread.id;
        const source = isBotWork(ctx, parentId)
          ? ('bot' as const)
          : ('agent' as const);

        const message = {
          text: p.prompt,
          attachments: [],
          telemetrySource: source,
          // A bot's thread carries `task` so its answer goes back to the bot; any other thread's child carries
          // `thread` (`started: true`) so the transcript shows the handoff card and links back to the parent,
          // even when the child runs in a different worktree or workspace.
          intent: bot
            ? {
                kind: 'task' as const,
                fromId: bot.id,
                fromName: bot.name,
              }
            : {
                kind: 'thread' as const,
                threadId: parentId,
                title: (parent.title || 'Untitled').slice(0, 200),
                started: true as const,
              },
        };

        // A git change waiting to run in its place goes first; the message waits for it.
        if (ctx.gitQueue.holds(thread.id)) {
          const queuedId = ctx.queue.add(thread.id, {
            ...message,
            telemetryIsNewThread: true,
          });

          if (queuedId) {
            ctx.trackMessageSent?.(thread.id, {
              delivery: 'queue',
              intent: message.intent,
              explicitSource: source,
              isNewThread: true,
            });
          }
        } else {
          await ctx.startTurn(thread.id, message);
          ctx.trackMessageSent?.(thread.id, {
            delivery: 'send',
            intent: message.intent,
            explicitSource: source,
            isNewThread: true,
          });
        }
      } catch (err) {
        if (threadId) {
          ctx.threads.discard(threadId);
          store.deleteThread(threadId);
        }

        await unmake();
        ctx.broadcastWorkspace();
        throw err;
      }

      ctx.broadcastWorkspace();
      const name = p.newWorktree
        ? p.newWorktree.existing || !p.newWorktree.base
          ? `a new worktree on ${p.newWorktree.branch}`
          : `a new worktree on ${p.newWorktree.branch}, cut from ${p.newWorktree.base}`
        : place.name;

      const inProject = groupGone
        ? ' (the project asked for is gone, so it is in No project)'
        : joins && joins.id !== 'default'
          ? `, in the project ${joins.name}`
          : '';

      const where =
        (place.workspaceId === parent.workspaceId
          ? name
          : `${place.workspaceName}, ${name}`) + inProject;

      const meta = store.thread(threadId!);
      const on = `${model.name}${meta?.effort ? ` at ${meta.effort} effort` : ''}`;

      if (bot)
        return `Started the thread "${p.title}" (id ${threadId}) in ${where}, on ${on}. Its answer arrives as a new message in this conversation, starting "[Message from ${p.title}]", when it's done; end your turn now.`;

      return linked
        ? `Started the thread "${p.title}" (id ${threadId}) in ${where}, on ${on}. It works on its own and doesn't report back; check on it with action check.`
        : `Started the thread "${p.title}" (id ${threadId}) in ${where}, on ${on}. It runs detached on its own and doesn't report back.`;
    },

    list(project?: string) {
      const self = ctx.bots.ofThread(parentId);
      const named = project?.toLowerCase();
      const projects = store.workspaces.filter(
        p =>
          !isBotPlace(p.id) &&
          (!named || p.id === project || p.name.toLowerCase() === named),
      );

      if (named && !projects.length)
        throw new Error(`There is no workspace called ${project}.`);
      const names = new Map(projects.map(p => [p.id, p.name]));
      const threads = store.threads
        .filter(
          t =>
            t.id !== parentId &&
            names.has(t.workspaceId) &&
            !t.archivedAt &&
            !t.automationId &&
            !t.reviewOf &&
            // Another bot's own threads are its business; this bot's own it can list.
            (!t.privateTo || t.privateTo === self?.id),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, LIST_LIMIT);

      if (!threads.length)
        return named
          ? `There are no threads in ${projects[0]!.name}.`
          : 'There are no threads in your workspaces.';

      return threads
        .map(
          t =>
            `- ${t.title} (id ${t.id}), in ${names.get(t.workspaceId)}: ${ctx.threads.status(t.id) === 'idle' ? 'idle' : 'working'}`,
        )
        .join('\n');
    },

    planMessage(threadId: string, text: string): ThreadPlan {
      const t = store.thread(threadId);
      if (!t || t.archivedAt)
        throw new Error(
          `There is no thread with id ${threadId}. List them with action list.`,
        );

      if (threadId === parentId) throw new Error('That is this conversation.');
      if (isBotPlace(t.workspaceId))
        throw new Error(
          ctx.bots.ofThread(parentId)
            ? "That is a bot's conversation: hand it work with message_bot."
            : "That is a bot's conversation and can't be messaged from another thread.",
        );

      const self = ctx.bots.ofThread(parentId);
      if (t.privateTo && t.privateTo !== self?.id)
        throw new Error(
          `There is no thread with id ${threadId}. List them with action list.`,
        );

      const place = places().find(
        p =>
          p.workspaceId === t.workspaceId &&
          p.worktreeId === (t.worktreeId ?? null) &&
          p.placement === t.placement,
      );

      return {
        threadId: t.id,
        title: t.title,
        prompt: text,
        workspaceId: t.workspaceId,
        worktreeId: t.worktreeId ?? null,
        placement: t.placement,
        places: place ? [place] : [],
      };
    },

    message(threadId: string, text: string) {
      const bot = ctx.bots.ofThread(parentId);
      const t = store.thread(threadId);
      if (!t || t.archivedAt)
        throw new Error(
          `There is no thread with id ${threadId}. List them with action list.`,
        );

      if (threadId === parentId) throw new Error('That is this conversation.');
      if (isBotPlace(t.workspaceId))
        throw new Error(
          bot
            ? "That is a bot's conversation: hand it work with message_bot."
            : "That is a bot's conversation and can't be messaged from another thread.",
        );

      if (t.privateTo && t.privateTo !== bot?.id)
        throw new Error(
          `There is no thread with id ${threadId}. List them with action list.`,
        );

      // A bot's messages wait in the thread's bot queue, which pauses while the user is working or typing there: they
      // never interrupt the user's own turn. From any other thread, it goes into the normal queue. Either way a
      // thread's message says which thread sent it.
      const sender = store.thread(parentId);
      const from = sender?.title ?? 'Untitled';
      const paused = Boolean(bot);
      const message = {
        text: bot ? text : threadMessageText(from, parentId, text),
        attachments: [],
        intent: bot
          ? {kind: 'task' as const, fromId: bot.id, fromName: bot.name}
          : {
              kind: 'thread' as const,
              threadId: parentId,
              title: from.slice(0, 200),
            },
      };

      const queuedId = paused
        ? ctx.queue.addBotMessage(threadId, message)
        : ctx.queue.add(threadId, message);

      if (queuedId) {
        ctx.trackMessageSent?.(threadId, {
          delivery: 'queue',
          intent: message.intent,
        });
      }

      if (bot && t.board) {
        const prevReview = t.board.botReview;
        const nextReview = prevReview
          ? {
              ...prevReview,
              feedbackBotIds: prevReview.feedbackBotIds.includes(bot.id)
                ? prevReview.feedbackBotIds
                : [...prevReview.feedbackBotIds, bot.id],
            }
          : undefined;

        store.setThreadBoard(threadId, {
          ...t.board,
          ...(nextReview && {botReview: nextReview}),
          lastBotFeedback: {
            botId: bot.id,
            botName: bot.name,
            at: Date.now(),
          },
        });
      }

      const markedUnread = ctx.attention.markUnread(threadId);
      if (markedUnread || (bot && t.board)) ctx.broadcastWorkspace();

      // Why a message in the bot queue hasn't gone out yet.
      const state = queuedId && paused && ctx.queue.botQueueState(threadId);
      const why = !state
        ? ''
        : t.board?.botReview?.phase === 'waiting'
          ? ' It will be delivered once all stage bots finish checking in.'
          : state.paused
            ? state.reason === 'typing'
              ? ' The queue is paused while the user is typing and will resume once the input box is empty and activity stalls.'
              : state.reason === 'manual'
                ? ' The queue is manually paused by the user.'
                : ' The queue is paused while the user is working on the thread and will resume when activity stalls.'
            : '';

      if (bot)
        return queuedId
          ? `Queued it for "${t.title}" (id ${threadId}, message_id ${queuedId}).${why} You can update or remove it with werk_threads (queue_update / queue_remove) before it sends. Its answer arrives as a new message in this conversation, starting "[Message from ${t.title}]", when it's done; end your turn now.`
          : `Sent it to "${t.title}" (id ${threadId}). Its answer arrives as a new message in this conversation, starting "[Message from ${t.title}]", when it's done; end your turn now.`;

      return queuedId
        ? `Queued it for "${t.title}" (id ${threadId}): that thread is busy, so it reads the message once its current turn ends, unless the user sends it in sooner. It will see the message came from this thread, but works on its own and doesn't report back.`
        : `Sent it to "${t.title}" (id ${threadId}). It sees the message came from this thread, but works on its own and doesn't report back.`;
    },

    queueList(threadId?: string) {
      const bot = ctx.bots.ofThread(parentId);
      if (!bot) throw new Error('Only bots can inspect bot message queues.');

      const formatEntry = (
        tid: string,
        msgs: ReturnType<typeof ctx.queue.listBotMessages>,
        paused: boolean,
        reason?: string,
      ) => {
        const meta = store.thread(tid);
        const title = meta?.title ?? tid;
        const status = paused ? `paused (${reason ?? 'working'})` : 'active';

        const lines = msgs.map(m =>
          formatQueuedBotItem(
            {
              id: m.id,
              text: m.text,
              fromId: m.intent?.kind === 'task' ? m.intent.fromId : undefined,
              fromName:
                m.intent?.kind === 'task' ? m.intent.fromName : undefined,
            },
            bot.id,
            {maxLength: 240},
          ),
        );

        return `- "${title}" (thread ${tid}) [${status}]:\n${lines.join('\n')}`;
      };

      if (threadId) {
        const t = store.thread(threadId);
        if (!t || t.archivedAt || (t.privateTo && t.privateTo !== bot.id))
          throw new Error(
            `There is no thread with id ${threadId}. List them with action list.`,
          );
        const msgs = ctx.queue.listBotMessages(threadId);
        if (!msgs.length)
          return `No bot messages are currently queued for "${t.title}" (id ${threadId}).`;
        const state = ctx.queue.botQueueState(threadId);

        return formatEntry(threadId, msgs, state.paused, state.reason);
      }

      const queues = ctx.queue.allBotQueues().filter(q => {
        const t = store.thread(q.threadId);

        return t && !t.archivedAt && (!t.privateTo || t.privateTo === bot.id);
      });

      if (!queues.length)
        return 'No bot messages are currently queued on any thread.';

      return queues
        .map(q => formatEntry(q.threadId, q.messages, q.paused, q.reason))
        .join('\n');
    },

    queueUpdate(threadId: string, messageId: string, text: string) {
      const bot = ctx.bots.ofThread(parentId);
      if (!bot) throw new Error('Only bots can update queued bot messages.');
      const t = store.thread(threadId);
      if (!t || t.archivedAt || (t.privateTo && t.privateTo !== bot.id))
        throw new Error(`There is no thread with id ${threadId}.`);
      ctx.queue.updateBotMessage(threadId, messageId, bot.id, text);

      return `Updated queued message ${messageId} on "${t.title}" (id ${threadId}).`;
    },

    queueRemove(threadId: string, messageId: string) {
      const bot = ctx.bots.ofThread(parentId);
      if (!bot) throw new Error('Only bots can remove queued bot messages.');
      const t = store.thread(threadId);
      if (!t || t.archivedAt || (t.privateTo && t.privateTo !== bot.id))
        throw new Error(`There is no thread with id ${threadId}.`);
      ctx.queue.removeBotMessage(threadId, messageId, bot.id);

      return `Removed queued message ${messageId} from "${t.title}" (id ${threadId}).`;
    },

    planUpdate(input) {
      const targetId = input.threadId ?? parentId;
      const t = store.thread(targetId);
      if (!t)
        throw new Error(
          `There is no thread with id ${targetId}. List them with action list.`,
        );

      const self = ctx.bots.ofThread(parentId);
      if (t.privateTo && t.privateTo !== self?.id)
        throw new Error(
          `There is no thread with id ${targetId}. List them with action list.`,
        );

      const changes: ProposalChange[] = [];
      let nextTitle = t.title;

      if (input.title !== undefined) {
        const trimmed = input.title.trim();
        if (!trimmed) throw new Error('Thread title cannot be empty.');

        if (trimmed !== t.title) {
          nextTitle = trimmed;
          changes.push({label: 'Title', before: t.title, after: trimmed});
        }
      }

      let nextArchived: boolean | undefined;

      if (input.archived !== undefined) {
        if (input.archived && ctx.bots.ofThread(targetId))
          throw new Error("A bot's conversation can't be archived.");
        const isArchived = Boolean(t.archivedAt);

        if (input.archived !== isArchived) {
          nextArchived = input.archived;
          changes.push({
            label: 'Status',
            before: isArchived ? 'Archived' : 'Active',
            after: input.archived ? 'Archived' : 'Active',
          });
        }
      }

      if (changes.length === 0)
        throw new Error(`Nothing would change on "${t.title}".`);

      const place = places().find(
        p =>
          p.workspaceId === t.workspaceId &&
          p.worktreeId === (t.worktreeId ?? null) &&
          p.placement === t.placement,
      );

      return {
        threadId: t.id,
        title: nextTitle,
        prompt: '',
        workspaceId: t.workspaceId,
        worktreeId: t.worktreeId ?? null,
        placement: t.placement,
        places: place ? [place] : [],
        changes,
        ...(nextArchived !== undefined && {archived: nextArchived}),
      };
    },

    update(p) {
      const t = store.thread(p.threadId);
      if (!t) throw new Error(`Thread "${p.title}" is gone.`);

      const trimmed = p.title.trim();
      const titleChanged = Boolean(trimmed && trimmed !== t.title);
      if (titleChanged) store.updateThread(t.id, {title: trimmed});

      if (p.archived !== undefined) {
        if (p.archived && ctx.bots.ofThread(t.id))
          throw new Error("A bot's conversation can't be archived.");

        const targets = p.archived
          ? expandWithSubthreads(store.threads, [t.id])
          : [t.id];

        const now = Date.now();

        for (const id of targets) {
          if (p.archived && ctx.bots.ofThread(id)) continue;

          if (p.archived) {
            ctx.queue.clear(id);
          }

          if (p.archived && id !== parentId) {
            if (ctx.threads.status?.(id) !== 'idle') {
              ctx.stop(id);
            }

            ctx.threads.stopJobs?.(id);
          }

          store.updateThread(id, {
            archivedAt: p.archived ? now : undefined,
          });
        }
      }

      ctx.broadcastWorkspace();

      const changed = (p.changes ?? [])
        .map(c => `${c.label}: ${c.after}`)
        .join('; ');

      return `Updated thread "${trimmed || t.title}" (${changed}).`;
    },

    planSchedule(call: ScheduleCall): ThreadPlan | null {
      const t = call.remove
        ? scheduleTarget(call.threadId)
        : addTarget(call.threadId);

      // This thread's own schedules need no card, like reading its own state; another thread's are the user's call.
      if (t.id === parentId) return null;
      const had = call.id ? findRoutine(t.id, call.id) : undefined;
      // A full thread is refused here, not after the user approves a card that can't be saved.
      if (!call.remove && !had) ctx.threadRoutines.checkRoom(t.id);
      // Fixed now, so a reminder in N minutes is saved for the time the card shows, however long the user takes.
      const schedule = call.remove
        ? undefined
        : call.schedule
          ? resolveSchedule(call.schedule, Date.now())
          : had!.schedule;

      const changes: ProposalChange[] = !schedule
        ? [{label: 'Remove schedule', after: routineLine(had!)}]
        : [
            {
              label: had ? 'Change schedule' : 'Schedule',
              ...(had && {before: routineLine(had)}),
              after: describeSchedule(schedule),
            },
            {label: 'Message', after: call.prompt ?? had?.prompt ?? ''},
          ];

      const place = places().find(
        p =>
          p.workspaceId === t.workspaceId &&
          p.worktreeId === (t.worktreeId ?? null) &&
          p.placement === t.placement,
      );

      return {
        threadId: t.id,
        title: t.title,
        prompt: call.prompt ?? had?.prompt ?? '',
        workspaceId: t.workspaceId,
        worktreeId: t.worktreeId ?? null,
        placement: t.placement,
        places: place ? [place] : [],
        changes,
        ...(schedule && {schedule}),
      };
    },

    schedule(call: ScheduleCall) {
      const t = addTarget(call.threadId);
      const had = call.id ? findRoutine(t.id, call.id) : undefined;
      const schedule = call.schedule
        ? resolveSchedule(call.schedule, Date.now())
        : had?.schedule;

      const prompt = call.prompt ?? had?.prompt;
      if (!schedule || !prompt)
        throw new Error('schedule needs a prompt and a schedule.');

      const saved = ctx.threadRoutines.save(t.id, {
        ...(had && {id: had.id}),
        prompt,
        schedule,
      });

      const where = t.id === parentId ? 'this thread' : `"${t.title}"`;
      const when = describeSchedule(saved.schedule);

      return `${had ? 'Changed' : 'Scheduled'} on ${where} (schedule_id ${saved.id}): ${when}${saved.nextRunAt ? `, next at ${new Date(saved.nextRunAt).toLocaleString()}` : ''}. When it's due, its message arrives in that thread as a new turn, even if nobody is watching${saved.schedule.kind === 'once' ? ', and the reminder is then removed' : ''}. The user sees it under the clock in the thread's header. Tell the user in a line.`;
    },

    schedules(threadId?: string) {
      const t = scheduleTarget(threadId);
      const list = ctx.threadRoutines.list(t.id);
      const where = t.id === parentId ? 'This thread' : `"${t.title}"`;
      if (!list.length) return `${where} has no schedules.`;

      return [
        `${where} has ${list.length} schedule${list.length === 1 ? '' : 's'}:`,
        ...list.map(
          r =>
            `- schedule_id ${r.id}: ${describeSchedule(r.schedule)}${r.nextRunAt ? ` (next ${new Date(r.nextRunAt).toLocaleString()})` : ' (off)'}: ${r.prompt.split('\n')[0]}`,
        ),
      ].join('\n');
    },

    unschedule({threadId, id}) {
      const t = scheduleTarget(threadId);
      const had = findRoutine(t.id, id);
      ctx.threadRoutines.remove(t.id, id);

      return `Removed the schedule "${routineLine(had)}" from ${t.id === parentId ? 'this thread' : `"${t.title}"`}.`;
    },

    async check(threadId) {
      if (threadId) {
        const t = store.thread(threadId);
        if (!t || t.startedBy !== parentId)
          throw new Error(
            `This thread didn't start a thread with id ${threadId}.`,
          );

        return describe(threadId, true);
      }

      const started = children();
      if (!started.length) return "This thread hasn't started any threads.";

      return (await Promise.all(started.map(t => describe(t.id, false)))).join(
        '\n',
      );
    },
  };
}

/** A schedule in one line: when, then what. */
function routineLine(r: Pick<ThreadRoutine, 'schedule' | 'prompt'>): string {
  return `${describeSchedule(r.schedule)}: ${r.prompt.split('\n')[0]}`;
}
