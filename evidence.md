# Evidence: clean-up keeps page files when manifest.json is damaged

Before is commit bfe69ffc4. After is this pull request's change on top of it. All live runs used disposable development builds on macOS.

## Live app

| Scenario | Before | After |
| --- | --- | --- |
| Damaged list, restart, clean-up | page files 1 -> 0, page lost | page files 1 -> 1, page shown |
| Another conversation deleted, plan list damaged | 2 -> 0, live page lost | 2 -> 2, warning names the page |
| Then the plan list repaired | 0 -> 0 | 2 -> 1, only the deleted conversation's file removed |
| Imported page has a saved list | no | yes |

Screenshots:

- Bug, before: `final-before/02-repaired-after-clean-up.png`
- Bug, after: `final-after/02-repaired-after-clean-up.png`
- Delete and import, before: `delete-import-before/06-plan-page-after-both-clean-ups.png`
- Delete and import, after: `delete-import/06-plan-page-after-both-clean-ups.png`
- Imported page, after: `delete-import/07-imported-page-after-both-clean-ups.png`

Raw output: `live-before-output.txt`, `live-after-output.txt`, `delete-import-before-output.txt`, `delete-import-output.txt`. The first two come from earlier runs of the same script; the `final-` runs gave the same counts.

## Commands

From the root of the checkout under test:

```sh
node <proof>/live-repro.mjs <label>
node <proof>/live-delete-import.mjs <label>
pnpm test --filter=@n8n-werk/host
pnpm typecheck
pnpm lint
```

The final live runs used a temporary copy of the verify-werk driver with its own ports (`WERKCTL`, `LOOPCTL_CHECKOUT`), because another card's app was using the default port.

## Checks

- New tests on the old code: 36 pass, 10 fail, as expected (`build-tests-before-fix.txt`)
- Four changed test files now: 47 pass, 0 fail (`related-tests-final.txt`)
- Full host suite, run 1: 2084 pass, 1 fail, 2 skipped (`host-suite-after.txt`)
- Full host suite, run 2: 2085 pass, 0 fail, 2 skipped (`host-suite-after-rerun.txt`)
- The run 1 failure is the new-thread telemetry test. It failed once in 120 repeats on the old code and once in 120 on the new code (`telemetry-test-old-vs-new.txt`).
- Typecheck and lint: exit 0 (`typecheck.txt`, `lint.txt`, which keeps the last 40 lines)

## Limits

- Clean-up of shared page files pauses for every conversation while any page's list is missing or damaged. Pages imported before this change have no list, so they cause the pause too.
- The manifest damage, file ages and stale-folder marker were set by script. The export was read through the app's own API. The file picker and the delete confirmation were answered by script.
- The failed-canvas case is covered by a host test, not in the live app.
- Live runs were on macOS only.
- Optimize storage deleting files of a half-saved page is a separate card.
