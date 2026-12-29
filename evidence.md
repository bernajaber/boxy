# Evidence: a message queued while a turn starts is never lost

Before = main `d83890a6b`. After = the same commit plus this branch's change, before it was committed and rebased on #82. Both ran as the real dev app on disposable data with a scripted model, on macOS.

| Claim | Before | After |
| --- | --- | --- |
| "Agent commit" clicked while a turn starts (start slowed by 1.5 s) | Request lost, no commit, log: `The agent is still working.` ([video](app/before-slow-commit.mp4), [end](app/before-slow-commit-2-end.png)) | Request waits, then the commit is made ([video](app/after-slow-commit.mp4), [waiting](app/after-slow-commit-1-just-after.png), [end](app/after-slow-commit-2-end.png)) |
| A queued message that can't be saved (forced `disk full`, "queue" setting) | Looks accepted, no error ([video](app/before-slow-save.mp4), [image](app/before-slow-save-1-just-after.png)) | Error shown, text back in the box ([video](app/after-slow-save.mp4), [image](app/after-slow-save-1-just-after.png)) |
| Same commit path at normal speed | Works ([video](app/before-normal-commit.mp4)) | Works ([video](app/after-normal-commit.mp4)) |

The normal-speed run did not reproduce the loss on main. It only shows the common path is unchanged.

## Checks

- `queue-starting-turn.test.ts`: 4 pass, 13 fail on main ([output](tests-before.txt)); 17 pass on the branch ([output](tests-after.txt)).
- Host suite: 2,103 pass, 0 fail, 2 skipped ([output](build-host-suite-after-review.txt)).
- Desktop suite: 1,130 pass, 0 fail, 2 skipped ([output](desktop-suite-final.txt)).
- `pnpm typecheck` and `pnpm lint`: exit 0 in Build. No source file changed since.

## Repeat it

Tests, from `packages/host`:

```sh
node --import tsx --import ./raw-loader.mjs --test --test-timeout=40000 --test-reporter=spec test/queue-starting-turn.test.ts
```

App, from the root of a throwaway checkout (`PROOF` is this folder's absolute path; needs ffmpeg in `/opt/homebrew/bin`):

```sh
node "$PROOF/slow-start.cjs" packages/host/src/app-context.ts   # skip for normal speed
W=.agents/skills/verify-werk/werkctl.mjs
node $W launch --fresh --task proof
node $W seed project demo --task proof
node "$PROOF/drive-proof.mjs" proof after-slow "$PROOF/app" save   # leave out `save` for normal speed
node $W cleanup --task proof
```

[slow-start.cjs](slow-start.cjs) adds the delay and the forced save failure. It was applied only to throwaway copies, never to the branch.

Raw app output: [before, slowed](app/before-slow.txt), [after, slowed](app/after-slow.txt), [before, normal](app/before-normal.txt), [after, normal](app/after-normal.txt).

## Limits

- In a brand-new thread, Stop while the first turn starts still deletes the thread and a message queued behind it. Main does the same; out of scope here.
- The save error lands inside the answer being streamed and splits it. Once the turn ends the error card is no longer in view; the text stays in the box.
- Failed starts, interrupt and steer are proven by host tests, not by recordings.
- The text returning to the box is proven by the recording only; no automated test covers it.
- Not run on Windows or Linux.
