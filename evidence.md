# Evidence: optimize storage keeps the files of a half-saved page

Before: main at c525c39b. After: the same commit with this fix.

| Check | Before | After |
|---|---|---|
| Same crash data, stored files deleted | 48 of 48 | 0 of 48 |
| Running app, stored files deleted | 10 of 11 | 0 of 48 |
| `optimize-storage.test.ts` with the new tests | 3 of 16 fail | 16 of 16 pass |

- The app was killed mid-save, reopened, and asked to optimize storage through its internal call. The app has no button for it.
- The kill lands at a different moment each run, so live counts differ. The same-data row removes that difference.
- In the live run on main, the 1 file kept was most likely stored but not yet removed from the page folder at the kill. The counts fit: 11 stored + 441 left = 452, for a page of 451 files.
- Screenshots look the same before and after. They only show that the conversation still exists.

## Checks
- Full host suite with the fix: 2122 tests, 2120 pass, 0 fail, 2 skipped. One loop in a new test was then changed for lint, and that file was rerun.
- Typecheck, lint and package boundaries pass.
- Knip: fails on main too, with identical output.

## Repeat it
From the checkout root:

```sh
SNAPSHOT=<folder> node <proof>/live-repro.mjs <label>
zsh <proof>/same-data.sh <folder> <main checkout> <fixed checkout>
cd packages/host && node --import tsx --import ./raw-loader.mjs --test test/optimize-storage.test.ts
```

## Same crash data, raw output
```
== main: c525c39b9, changed files: 0
stored files before: 48
Optimizing storage in <temp copy>/main…
Done in 4.2s
  Synced blobs: 24.3 MB -> 11.0 MB (saved 13.3 MB)
  Previews migrated to CAS: 1
  Subagent logs gzipped:    0
  Turn patches gzipped:     0
  Orphan preview assets GC: 48
original stored files deleted: 48
original stored files kept:    0
== fix: c525c39b9, changed files: 4
stored files before: 48
Optimizing storage in <temp copy>/fix…
Kept all shared page files: manifest.json is unreadable or may be incomplete in threads/45a11842-1a24-4d3a-bf2b-6c353381f401/previews/558aff35785247fb
Done in 3.6s
  Synced blobs: 24.3 MB -> 12.3 MB (saved 12.0 MB)
  Previews migrated to CAS: 1
  Subagent logs gzipped:    0
  Turn patches gzipped:     0
  Orphan preview assets GC: 0
original stored files deleted: 0
original stored files kept:    48
== both versions started from the same stored files
```

## Running app, before
```
killed mid-save: stored 11 (5 when the kill was sent), plain files left 441, list written: false
after reopening: stored 11, page folder there: true, list: false
optimize storage said: {"beforeBytes":26742884,"afterBytes":12327492,"savedBytes":14415392,"previewsMigrated":1,"agentsCompressed":0,"turnsCompressed":0,"previewAssetsRemoved":10,"durationMs":1958}
stored files of the page after optimize storage: 1 of 11
conversation folder still there: true
DELETED
```

## Running app, after
```
killed mid-save: stored 48 (5 when the kill was sent), plain files left 403, list written: false
after reopening: stored 48, page folder there: true, list: false
optimize storage said: {"beforeBytes":25492787,"afterBytes":12573102,"savedBytes":12919685,"previewsMigrated":1,"agentsCompressed":0,"turnsCompressed":0,"previewAssetsRemoved":0,"durationMs":2662}
stored files of the page after optimize storage: 48 of 48
conversation folder still there: true
KEPT
```

## Limits
- The interrupted save is not finished, so the page can still be incomplete.
- Clean-up of shared files stays paused while a marked page exists (accepted by the user).
- Files already deleted by the old version can't be recovered, and a partial list it wrote can't be recognised.

Screenshots: `before-main/02-conversation-alive-after-optimize.png`, `after-final/02-conversation-alive-after-optimize.png`
