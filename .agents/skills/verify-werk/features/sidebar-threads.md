# Sidebar and threads

## Sub-features

- New thread (home screen "What would you like to do in demo?", with Recent threads).
- Place rows under a project: the branch ("main"), each worktree ("feat-x"), or "Threads" for a project without git.
  No thread rows: each place shows its thread count and a status dot. Clicking the row starts a new thread there;
  clicking the dot opens the thread that needs you.
- Threads are switched, renamed and archived from the title bar: thread title (shows the conversation) and its
  chevron "Switch thread" (New thread, the place's threads, Rename thread, Copy thread ID, Archive thread).
- Rail: Home, Bots, Find, the projects, New project, then Memory (dot when suggestions wait) and Settings.

## Driving it with werkctl

New thread in a place:

```sh
pnpm werkctl click button feat-x --task t          # or "Threads" in a project without git
pnpm werkctl send "hi" --task t
pnpm werkctl call getAppState --task t            # the thread's worktreeId / workspaceId
```

End state: the path reads "demo / feat-x / New thread"; after the send the row's count goes up.

Open the thread that needs you: `snapshot --interactive`, then click the button named
"Open <title>, a thread finished, not read yet" (the place's dot).

Switch, rename, archive:

```sh
pnpm werkctl click button "Switch thread" --task t
pnpm werkctl click menuitem "Rename thread" --task t   # or double-click the thread title in the path
```

Archive end state: the thread in `getAppState().threads` has a numeric `archivedAt` (there is no `archived` flag).

Switch between the workspace pages (turn on Settings → Feature flags → Board first):

```sh
pnpm werkctl click button Board --task t
pnpm werkctl click button 'Enable board' --task t  # first visit only
pnpm werkctl wait-for button 'Board options' --task t
pnpm werkctl click button Threads --task t
pnpm werkctl wait-for button 'Workspace settings' --task t
pnpm werkctl click button Board --task t
pnpm werkctl wait-for button 'Board options' --task t
```

The selected button and page must switch together, even while the host is saving the previous selection.
After `reload`, the board still shows its stages, not the setup screen.

A project's "+" (Projects flag on, a Git workspace): hover the project's header and click `button "New in <project>"`.
It offers two paths:

- `menuitem "New thread"`: a thread of the project's own. The page says "in <project>"; after `send` the thread is
  available from the project's Threads tab, with `worktreeId: null` and `workspaceGroupId` in `getAppState`,
  and `git worktree list` is unchanged. Named projects no longer expand a thread tree in the sidebar.
- `menuitem "New worktree…"`: opens the New worktree dialog (see `worktrees.md`); the worktree it makes is added to
  `git worktree list` and lands in that project.

Pinned threads: right-click a visible thread row, `menuitem "Pin thread"` (or `"Unpin thread"`).
`getAppState` shows `pinned: true`. A project made with the inline `button "New project"` row (type the name,
Enter) starts with one pinned, empty "New thread", which opens and is available in the project's Threads tab.

Projects are made with `call saveWorkspaceGroup '[<workspaceId>, {…}, "create"]'`; a worktree joins one with
`call moveWorktreesToGroup`.

## Gotchas

- The row's count is covered by its hover actions (… and compose); move the mouse away before a screenshot.
- Rail button names include what needs you ("Memory · 1 suggestion"); match with `/^Memory/`.
- Don't click "New project": it opens a native folder picker. Use `seed project <name>`.
