# Worktrees

## Sub-features

- Branch row under a project ("main") with a switch-or-create field.
- "New worktree…" dialog: find a branch or name a new one, create from the current branch.
- The new worktree shows as its own row in the sidebar with its threads ("No threads yet").

## How to get to it (user POV)

Click the branch row ("main") under the project; a "Switch or create branch" field appears with "New worktree…". The dialog asks "Find a branch, or name a new one…"; typing a new name offers "Create <name> from main"; Enter creates it.

## Driving it with werkctl

```sh
pnpm werkctl click button main --task t
pnpm werkctl click button "New worktree…" --task t
pnpm werkctl snapshot --root dialog --task t
pnpm werkctl insert feature-x --task t
pnpm werkctl wait-for button "Create feature-x from main" --task t
pnpm werkctl press Enter --task t
pnpm werkctl wait-for button feature-x --task t
git -C "$TMPDIR"/loop-verify/*/repos/demo worktree list
```

End state: sidebar `button "feature-x"` with `button "Fold feature-x" (expanded)` and "No threads yet"; `git worktree list` shows the new worktree on branch `feature-x`, under the test instance's `data/worktrees/`.

## Gotchas

- The dialog's textbox is focused when it opens; `insert` types into it without a lookup.
- With a fresh repo the dialog says "No branches yet" until you type.
- Worktrees land in the instance's data folder, so `cleanup` removes them with the rest.

## Moving a thread into a worktree (agent tool `werk_worktree`)

Script: `.n8n-loop/verify/worktree-move.json` (`run_script` writing a file, then create `feat/move-test`; then "go back" switches to main) and `.n8n-loop/verify/worktree-stay.json` (create, user picks Stay here).

```sh
pnpm werkctl model .n8n-loop/verify/worktree-move.json --task t
pnpm werkctl send "make a note and move it" --task t
pnpm werkctl wait-for button "/^Move and bring my/" --task t
pnpm werkctl click button "Move and bring my 1 uncommitted file" --task t   # or press Enter for plain Move
pnpm werkctl wait-settle --task t
git -C "$TMPDIR"/loop-verify/*/repos/demo worktree list
```

End state: a "Moved this thread" card (target, "1 uncommitted file came along" or "Your … stayed behind", branch line); only the newest move card has the "You can move back from the workspace bar" footer; the file is untracked in the new worktree under `data/worktrees/`, not in the repo. "Stay here" leaves a "Stayed in your main checkout" note, folded into "Worked for Ns" once the turn ends, and the model gets "The user rejected this action."

- The pending card has focus, so `press Enter` picks the row under the cursor (the first, "Move").

## Where new worktrees go, and adding ones from disk

Workspace settings (Actions for <project> → Workspace settings) has "New worktrees go in": App data (default), Inside the repo (`<repo>/.worktrees/<branch>`, added to `.git/info/exclude`), or a picked folder (`<folder>/<repo>/<branch>`). Worktrees git knows about that Boxy doesn't track show in the New worktree dialog under "Worktrees on disk"; Enter adds them. Their menu says "Remove from Boxy…", which keeps folder and branch.

- Menu items carry their hint in the accessible name: use `click menuitemradio "/^Inside the repo/"`.
- The folder picker is native and `window.n8nWerk` is read-only, so set a custom folder with `call updateWorkspace '[<id>, {"name":…, "sources":[{"kind":"folder","path":…}], "worktreeLocation":{"kind":"folder","path":…}}]'`.
- Remove asks with `window.confirm`: stub it first with `eval "window.confirm=()=>true"`.
- Make outside worktrees with `git -C repos/demo worktree add <path> -b <branch>`.
- The sidebar shows "N more worktrees found · Import" under this computer's places when git has worktrees the sidebar lacks; it opens a multi-select (options are `option "/<branch>/"`, click or space ticks, `press Meta+a` ticks all, Enter adds). `wait-for text` doesn't see the dialog's "N of M selected" header; read it with `snapshot --root dialog`. A fresh launch keeps folders outside `repos/`, so `rm -rf` old outside worktrees first.

## Keyboard access to Manage worktrees

Press Meta+K and enter `worktrees` in the command search field. Press Enter. Use `snapshot --root dialog` to check the **Manage worktrees** dialog. Tab and Shift+Tab move between the search field, the tabs and the actions. On the tabs, use the left and right arrow keys to move focus. Press Enter to select a tab. In the search field, use the up and down arrow keys to move through results. Space selects a row when the search field is empty.
