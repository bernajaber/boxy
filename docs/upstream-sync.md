# Upstream Sync with `n8n-io/werk`

Boxy is a personal fork of [`n8n-io/werk`](https://github.com/n8n-io/werk). To keep merge conflicts small and preserve the common git ancestor (`merge-base`), upstream changes are brought in incrementally in tag batches (`<= 30` commits per PR when possible) rather than accumulated over long periods.

## Rules

- Always start from clean, up-to-date Boxy `main` and create a real merge commit with `git merge --no-ff`.
- **Prerequisite for the first sync**: `scripts/brand.mjs` must be repaired and `node scripts/brand.mjs --check` must pass on clean `main` before starting the first sync PR (do not run a sync batch while the base branding check fails).
- **Never squash** a sync PR: squashing discards the `merge-base` with `n8n-io/werk` and causes the same files to conflict again on every future sync.
- **No auto-merge**: every sync PR goes through human PR review and a manual **Create a merge commit**.
- **No Linear writes**: sync checks and PRs stay read-only with respect to Linear.
- Keep internal `@n8n-werk/*` package names, `WERK_*` environment variables, and `.github/workflows/ci.yml` intact so upstream merges stay clean.

## Step-by-step workflow

### 1. Start from clean `main` and detect drift (read-only)

Ensure you have **Git 2.39 or newer** (required for `git merge-tree --write-tree -z` typed conflict records) and are on clean, up-to-date Boxy `main`, then run the detector. It fetches `n8n-io/werk` into temporary refs (`refs/tmp/upstream-sync/*`), measures `merge-base`, pending commits, and per-tag conflict counts via `git merge-tree --write-tree -z`, prints each target's full peeled 40-character commit SHA, alerts on sensitive areas (`ci.yml`, `electron-builder*.yml`, `telemetry`, `feedback`, `updater`), and cleans up without touching `FETCH_HEAD`, remote-tracking refs, local tags, or your checkout:

```sh
git checkout main
git pull --ff-only origin main
node scripts/check-upstream-sync.mjs --detect
```

### 2. Fetch the exact target commit and merge with `--no-ff`

Create a branch from clean `main`, fetch the exact tag from `n8n-io/werk` (without relying on preexisting local tags), verify that the peeled commit matches the `<expected-commit-sha>` printed by `--detect`, and pass that exact immutable commit ID to `git merge --no-ff`:

```sh
TARGET_TAG=v0.1.113
EXPECTED_SHA=0000000000000000000000000000000000000000 # replace with the 40-char SHA from --detect
git checkout -b "sync/werk-$TARGET_TAG" &&
git fetch --no-tags https://github.com/n8n-io/werk.git "refs/tags/$TARGET_TAG" &&
test "$(git rev-parse 'FETCH_HEAD^{commit}')" = "$EXPECTED_SHA" &&
git merge --no-ff "$EXPECTED_SHA"
```

### 3. Resolve conflicts using the 3-class playbook

1. **Fork-owned configuration and docs** (`README.md`, `apps/desktop/electron-builder.yml`, `apps/cli/package.json`, `.github/workflows/boxy-ci.yml`): keep Boxy's fork settings (`git checkout --ours` when needed) while selectively porting non-conflicting upstream build improvements.
2. **Upstream deletions (`modify/delete`)** (for example `.agents/skills/*` removed upstream): accept the upstream deletion (`git rm`) unless Boxy explicitly depends on the deleted file.
3. **Shared code and silent auto-merges** (`scripts/smoke-win.mjs`, `packages/host/src/data-lock.ts`, `apps/desktop/electron-builder.signed.yml`, or newly added files containing `n8n Werk` / `.n8n-werk`): keep upstream behavior, restore Boxy names/paths, and verify no `signtoolOptions` or `Uninstall n8n Werk.exe` slipped in without a git conflict.

### 4. Rebrand, format, and verify fork invariants

Run the branding script, immediately reformat (shortening `n8n Werk` to `Boxy` changes line lengths and can fail `oxfmt --check`), and run the invariant verifier:

```sh
node scripts/brand.mjs
pnpm exec oxfmt
node scripts/check-upstream-sync.mjs --verify
```

Then run the root sync suite (which `Boxy CI` does not run yet) alongside the release suite and workspace checks:

```sh
node --test scripts/check-upstream-sync.test.mjs scripts/release*.test.mjs
pnpm lint
pnpm boundaries
pnpm typecheck
pnpm test
```

### 5. Review and merge manually

Push the branch, open a pull request, wait for `Boxy CI` and human review, and merge manually using **Create a merge commit** (never squash, no auto-merge).

## The 7 fork invariants (`--verify`)

`node scripts/check-upstream-sync.mjs --verify` enforces all seven fork invariants plus `node scripts/brand.mjs --check`:

1. **App identity**: `appId` is `com.bernajaber.boxy` and `productName` is `Boxy` in `apps/desktop/electron-builder.yml`.
2. **Isolated data directory**: `APP_DATA_DIR` is `'.boxy'` in `packages/protocol/src/constants/paths.ts` and `apps/desktop/src/main/index.ts` does not reference `user-data-migration`.
3. **Telemetry off by default**: `DEFAULT_POSTHOG_KEY` is `''` and `resolveNodeTelemetryConfig` / `resolveBrowserTelemetryConfig` return `enabled: false` in `packages/telemetry/src/config.ts`.
4. **Opt-in feedback only**: `createFeedbackDelivery` and `createInterviewDelivery` in `packages/host/src/feedback/feedback-delivery.ts` send zero requests when unset or when `WERK_FEEDBACK_ENABLED='false'`, and send only to the opted-in URL when configured.
5. **Release feed, links, and CLI binary**: `apps/desktop/electron-builder.yml`, `apps/desktop/src/main/updater.ts` (`RELEASES_URL`), `apps/desktop/src/renderer/src/features/settings/updates-tab.tsx` (`RELEASES_PAGE_URL` if present), `scripts/release-github.mjs`, `scripts/release-candidate.mjs`, and `scripts/install-linux.sh` point to `bernajaber/boxy`, and `apps/cli/package.json` maps `bin.boxy` to the entry built by `apps/cli/scripts/build.mjs`.
6. **Deep-link protocols**: `apps/desktop/electron-builder.yml` registers exactly `[boxy, werk]` schemes.
7. **Windows lock, smoke installer, and signing**: `WINDOWS_HOLDER_IMAGE` in `packages/host/src/data-lock.ts` matches `Boxy.exe`/`boxy.exe` and rejects `n8n Werk.exe`, `scripts/smoke-win.mjs` launches `Boxy.exe` and cleans up with `Uninstall Boxy.exe`, and `apps/desktop/electron-builder*.yml` contains no `signtoolOptions`.
