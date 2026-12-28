---
name: verify-werk
description: Prove a change to Boxy works by driving the real desktop app (dev build, its own data folder, a scripted fake model) through the user's path with werkctl, and leave evidence (screenshots, accessibility snapshots, side effects, a verdict). Use after changing anything a user can see or trigger in apps/desktop, and to reproduce a bug before fixing it.
---

# Verifying Boxy in the running app

`werkctl` launches a dev build of this checkout on its own data folder, drives it through real mouse and key events
over the Chrome DevTools Protocol, and plays a scripted fake model so every run is repeatable and free. Your own
Boxy and `~/.n8n-loop` are never touched.

Every command prints one JSON object (`{"ok": true, ...}` or `{"ok": false, "error", "near"}`) and exits 0 or 1.
Pass `--task <name>` to every command of a run: steps, screenshots and snapshots go to `.n8n-loop/evidence/<name>/`.

```sh
pnpm werkctl <command> [args] --task <name>
# same as: node .agents/skills/verify-werk/werkctl.mjs …
```

## When to use

- After changing anything in `apps/desktop` a user can see or trigger, before you report it done.
- To reproduce a bug before fixing it (the repro becomes the proof that the fix works).
- Not for pure logic with unit tests and no UI path; say `unit-test-verified` instead.

## 1. Launch

```sh
pnpm werkctl launch --fresh --task my-change
pnpm werkctl seed project demo --task my-change     # a git repo with one commit, added as a project
```

- First launch takes about 30 s while Vite builds; later ones are faster. A second `launch` while one is up does
  nothing (`"already": true`). The dev build watches the checkout, so edits rebuild while it runs.
- `launch` seeds the `fake` profile (fake credential, `fake-main` for threads, `fake-small` for titles, memory and
  review guides), sets the approval policy to `auto`, and runs `doctor`.
- The window stays hidden so it never covers the user's screen; `launch --show` opens it (in the background) for
  someone to watch. Clicking the test app's Dock icon also shows it.
- To try a real model: `pnpm werkctl profile <name>` with a profile from `.n8n-loop/verify/models.json`.
- State lives in `$TMPDIR/loop-verify/<hash>/`: `data/` (the app's data folder), `home/` (its `~/.n8n-loop`),
  `repos/<name>` (projects you seeded), `logs/`.

## 2. Doctor

`pnpm werkctl doctor` checks the instance is ours and healthy: processes alive, debugging port owned by our
Electron, `devData().path` is our `data/`. If any check fails, stop: the verdict is `blocked`, naming the check.
`pnpm werkctl logs --tail 80` (app) or `--file fake` shows what happened.

## 3. Look, then act

```sh
pnpm werkctl snapshot --interactive          # what you can act on: role "name" (states) [ref]
pnpm werkctl snapshot --root main            # one region, with its text
pnpm werkctl screenshot before-send          # NN-before-send.png in the task folder
pnpm werkctl find button "/^Bots/"           # count, refs, boxes
```

Elements are found by accessibility role and name (the `aria-label` or visible text), exactly or as `/regex/`.
There are no test ids. Snapshot first, then use the names you see.

```sh
pnpm werkctl click button Settings
pnpm werkctl click button "Fake title" --right          # context menu
pnpm werkctl click e4301                                 # a ref from the last snapshot, when names repeat
pnpm werkctl click --at 1238,279                         # a point (CSS px), for what no snapshot lists: inside a frame
pnpm werkctl hover e4301                                 # reveals row actions
pnpm werkctl drag tab notes.md --to 1030,780             # drag and drop to a point (CSS px) or --to <ref> [--edge right]
pnpm werkctl drag e2237 --to 640,619 --shot mid-drag     # a resize handle drags too; --shot captures it held there
pnpm werkctl drag tab notes.md --to 1030,780 --shot outline --cancel   # held there, then let go without a drop
pnpm werkctl type textbox "Message" "hello"
pnpm werkctl press Meta+K        # also Enter, Escape, "Shift+Tab Enter"
pnpm werkctl insert "feature-x"  # into whatever has focus (fields with no name)
pnpm werkctl send "write a hello file"                   # composer + Enter, returns the thread id
pnpm werkctl wait-for button "Run now" --timeout 5000    # or --gone
pnpm werkctl wait-settle --timeout 60000                 # no turn running, no model call, DOM quiet
pnpm werkctl reload                                      # persistence checks
```

A lookup that finds nothing, or more than one match without `--nth`, fails with the closest names (`near`) and a
screenshot. Read `near` before guessing again.

Fields that only exist while focused (inline rename) lose focus between commands; do the follow-up in the same
command: `click e589 --double --then-press-first Meta+A --then-type "New name" --then-press Enter` (the row's ref).

`eval <js>` and `call <method> [json-args]` (`window.n8nWerk[method]`) are for setting up and reading state. They
are marked as not a user path in the evidence and never prove an action.

## 4. Script the model

The fake model plays turns you load, one per request:

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/write-file.json
pnpm werkctl requests --last 3     # what the app sent: model, last message, tools offered, flags
```

```json
{
  "turns": [
    {
      "expect": "write a hello file",
      "say": "I'll create it.",
      "tools": [
        {
          "name": "run_script",
          "args": {
            "title": "Write hello.txt",
            "code": "await fs.write(\"hello.txt\", \"hi\\n\");\nreturn \"ok\";"
          }
        }
      ]
    },
    {"say": "Created `hello.txt`."}
  ]
}
```

- `say` streams text; `tools` are tool calls in order (use the tool names the app offers, see `requests`).
- `expect`: substring or `/regex/` the last user or tool message must match. A mismatch is flagged, so the run
  fails at the step that went wrong.
- `error: {status, message}` for error paths, `chunkDelayMs` / `firstTokenDelayMs` / `hang: true` for stop and
  cancel paths, `reasoning`, `usage: {input, output}`.
- When the script runs out the model says `(fake model: no scripted turn left)` and `requests` flags it.
- Ready-made scripts are in `scripts/`; the feature files say which one each path needs.

To see what a crash leaves behind, `pnpm werkctl force-quit` kills the app and everything it started, without warning.
Open it again without `--fresh`, on the same data, with the turns it will ask for as it goes on by itself:

```sh
pnpm werkctl force-quit
pnpm werkctl launch --model after-crash.json
```

`pnpm --filter @n8n-werk/desktop test:e2e` does this for the cases in `docs/design/durable-threads.md`.

A turn cut off by `pnpm werkctl quit`, a normal quit, waits for the user with Continue instead.

## 5. Evidence and cleanup

```sh
pnpm werkctl evidence --verdict live-ui-verified --note "commit dialog commits and clears the panel" --task my-change
pnpm werkctl cleanup            # stops everything, removes data/home/repos; evidence stays
```

`evidence` writes `.n8n-loop/evidence/<task>/index.md`: every step with its screenshot or snapshot, and the verdict.
Link that file in your report. Leave the instance running if you'll keep working; clean up when done.

## The proof bar

- Go through the user's path: `click`, `type`, `press`, `send`. `eval` and `call` only set up or read state.
- Cover what the change can reach: success, cancel or stop, error, empty, and persistence after `reload`.
- Capture the trigger and the end state: a screenshot before and after, and the snapshot of the part that changed.
- One clean capture per claim. Every behaviour your report or PR claims needs its own screenshot of the end state,
  named after the claim (`screenshot alpha-paused`). A `NN-failed-click.png` is a missed step, never evidence: redo
  the step until a clean shot exists, or drop the claim.
- For a visible change, take the "before" on `main`: same path, same seed, in a separate worktree of `main`, with the
  matching name (`before-alpha-paused`, `after-alpha-paused`).
- Check side effects where they land: the file in `repos/<name>`, `git -C <repo> status` and `log`, the stored
  value through `call` (e.g. `getAppState`, `getSettings`), what the model was sent through `requests`.
- When a failure might be old, run the same path on `main` in a separate worktree (never `git stash`) and say so.

## Verdicts

End every run with exactly one:

- `live-ui-verified`: the user's path was driven in the app and the end state and side effects were seen. Name in
  `--note` only what a clean capture shows; a claim without one is unverified, so say so.
- `unit-test-verified`: no UI path; tests cover it.
- `type-check-only`: only `pnpm check` ran. Say why the app wasn't driven.
- `blocked`: the harness or environment failed (name the `doctor` check or error). Never a lesser pass.
- `failed`: the change doesn't do what it should. Say which step and what you saw.

## Attach to the PR

A PR for a visible change carries its before and after images, one table row per claim. Put the images on an orphan
`pr-assets/<name>` branch (never in the PR's own commits) and link them by commit:

```sh
git worktree add --orphan -b pr-assets/<name> "$TMPDIR/pr-assets-<name>"
cp .n8n-loop/evidence/<task>/NN-before-x.png "$TMPDIR/pr-assets-<name>/before-x.png"   # likewise after-x.png
git -C "$TMPDIR/pr-assets-<name>" add -A
git -C "$TMPDIR/pr-assets-<name>" commit -m "Screenshots for <PR or ticket>"
git -C "$TMPDIR/pr-assets-<name>" push origin pr-assets/<name>
sha=$(git -C "$TMPDIR/pr-assets-<name>" rev-parse HEAD)
git worktree remove "$TMPDIR/pr-assets-<name>"
```

- Link each one as `![after-x](https://raw.githubusercontent.com/n8n-io/werk/<sha>/after-x.png)` in the template's
  Before/After table, then `gh pr edit <n> --body-file <file>`.
- Read it back: `gh pr view <n> --json body` has every link, and
  `gh api "repos/n8n-io/werk/contents/after-x.png?ref=<sha>" --jq .name` finds every file.
- If you can't push or attach the images, stop and ask the user. Never write prose in place of a screenshot.

## Feature map

`features/README.md` lists every area of the app; mapped areas have a file with the user's path, the exact
werkctl commands, the end state that proves it, and gotchas. Read the file for the area you changed before driving
it. When you find a new path or gotcha, add it to that file.

## Gotchas everywhere

- Inside the agent sandbox, Electron runs with `--no-sandbox --disable-gpu` (werkctl adds them); that's expected.
- Names change with state: rail buttons add what needs you (`Bots · a thread needs approval`, `Memory · 2 suggestions`).
  Prefer `/^Bots/` or `/^Memory/`.
- Names repeat (a thread title appears as a tab and as a sidebar row). Use the ref from a fresh snapshot.
- A click while a menu is open only closes the menu. A `--double --then-type … --then-press Enter` after it finds no
  field: the text goes to the composer and Enter sends it. Close the menu, open the field, check it's in the
  snapshot (a thread's title gives `textbox "Tab name"`), then `click textbox "Tab name" --then-press-first Meta+A
  --then-type … --then-press Enter`.
- Disclosure rows like "Worked for 1s" are role `DisclosureTriangle`, not `button`.
- The app retries provider errors: one failing request needs four `error` turns to reach the error card.
- The test window is hidden by default, so it never pops up over your work. It still paints at full speed and takes
  screenshots, screencasts and input. To watch it, launch with `--show` (or click its Dock icon); a shown window that
  other windows cover runs its timers about once a second and paints no frames, so sub-second timing stretches.
- Don't click anything that opens a native dialog (folder pickers, "Create personal project"): werkctl can't drive
  them, and some write to your real home folder. Use `seed project` instead.
