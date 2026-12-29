# Evidence: deleting a project during an import leaves no orphan conversation

"Before" is PR #82's head (0b898413). "After" is the same checkout with this branch's `workspace-store.ts`.

## Running app (one run per version, same script)

Import a thread into workspace "doomed", delete "doomed" while the import runs, let it end, restart, then import normally into "keep".

| After the restart | Before | After |
|---|---|---|
| Conversations with no workspace | 1 | 0 |
| Conversation files | 3 | 0 |
| Pages left in the deleted project's folder | 1 | 0 |
| Shared page files (`preview-assets`) | 6,000 | 6,000 |

| Claim | Before | After |
|---|---|---|
| Import ended | `app/before-3-import-settled.png` | `app/after-3-import-settled.png` |
| After restart | `app/before-4-after-restart.png` | `app/after-4-after-restart.png` |
| Normal import | `app/before-5-normal-import.png` | `app/after-5-normal-import.png` |

The import was still running at the delete in both runs: shared files went from 11 to 6,000 (before) and 425 to 6,000 (after).

## Tests

- `tests-before.log`, `tests-after.log`: `thread-bundle.test.ts` plus the throwaway Postgres check, on both versions.
- `full-suite-summary.txt`: full parallel run during Build. 7 of 196 MCP tests failed there; all 196 passed when that package ran alone.

## Reproduce

In a disposable checkout, make `pickOpenFile` in `apps/desktop/src/main/electron-env.ts` return the synthetic export, then:

    node make-fixture.mjs big.loopthread 6000   # needs fflate, so run it from packages/host
    node run-app-proof.mjs <checkout> before <out>
    # copy the fixed packages/host/src/stores/workspace-store.ts into the checkout
    node run-app-proof.mjs <checkout> after <out>

## Limits

- The native file picker and the delete confirmation were bypassed; the test driver can't operate them.
- Shared files in `preview-assets` are not removed by this fix. The storage clean-up is expected to remove them later; not tested.
- The app was run on macOS only. See the pull request for CI.
