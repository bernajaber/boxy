# Releasing Boxy

[Release](https://github.com/bernajaber/boxy/actions/workflows/release.yml) ships the Apple Silicon Mac app, x86_64 Linux AppImage, Windows installer and CLI together as a **stable** [GitHub release](https://github.com/bernajaber/boxy/releases). Existing clients on the native feed receive these updates. Desktop releases do not deploy Cloud Run.

| Trigger                                                    | Which commit ships                                                                        | Publication                                                |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| Nightly at **03:17 Europe/Berlin**                         | The newest successful `main` push since the last release, if it contains relevant changes | Unattended once [enabled](#enable-nightlies)               |
| `pnpm release:now` or **Release → Run workflow → release** | The `main` commit at dispatch, after CI succeeds                                          | Approve the `release` environment in the same run          |
| **Release → prepared**                                     | The last [reviewed version and notes](#prepare-a-reviewed-release) merged into `main`     | Inspect the draft and dispatch [publish](#publish-a-draft) |

**Nightlies are off by default.** Merges and tags never trigger publication. [Version 0.1.97](#existing-installs) already moves older Mac installs to the Werk feed.

## Release on demand

From the repository root with Node 24, the pinned pnpm and an authenticated `gh` CLI, preview or start a release.

```sh
pnpm release:now --dry-run
pnpm release:now
```

The preview prints the dispatch command without calling GitHub. The actual command dispatches the workflow on `main`, regardless of your local branch. Leave `build_run` empty in the Actions UI. A failed CI check stops the run. If `main` changes while the planner waits, dispatch again. A commit that has already shipped is skipped.

Both normal entry points choose a patch above the higher of the desktop package version and the highest stable `vX.Y.Z` release. The build jobs set the version in their temporary checkouts. The published tag and assets record the shipped version, so `apps/desktop/package.json` on `main` can lag behind. The workflow never pushes version commits. When `GEMINI_API_KEY` is configured as a repository Actions secret, it summarizes up to 50 relevant commits and linked pull requests with Gemini (`gemini-4-neon`, overridable via `WERK_RELEASE_NOTES_MODEL`) into user-facing release notes plus a full comparison link, falling back to the raw commit list if the API is unavailable.

The [workflow](../.github/workflows/release.yml) serializes release operations. It checks `check`, `test-host`, `test-workspaces`, `macos-tests`, `linux-appimage`, `linux-sandbox`, `workflow-lint`, `cli-package` and `postgres` on the selected SHA. It signs and notarizes the Mac build, builds the Linux AppImage and Windows installer, tests the installed CLI, and checks all staged release files and updater manifests before publication. It binds the plan, notes, file hashes and tested SHA to the original run. Conflicting drafts or tags block the version.

## Configure GitHub once

Protect `main` with review and the nine [CI jobs](../.github/workflows/boxy-ci.yml) (`check`, `test-host`, `test-workspaces`, `macos-tests`, `linux-appimage`, `linux-sandbox`, `workflow-lint`, `cli-package` and `postgres`). Require reviewed changes to be current with `main`. Protect `v*` tags against updates and deletion, and allow the publisher to create them. Use read-only default Actions permissions. Restrict these [environments](https://github.com/bernajaber/boxy/settings/environments) to `main` **before** enabling the workflow. GitHub can create missing environments without protection rules.

| Environment       | Access and approvals                                                                                                                                                                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `release-signing` | Set `MAC_CERTIFICATE_P12_BASE64`, `MAC_CERTIFICATE_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` and `APPLE_TEAM_ID` here. Keep the Boxy Developer ID team (matching `APPLE_TEAM_ID`) and `com.bernajaber.boxy` bundle identity. `POSTHOG_CLI_API_KEY` is optional. |
| `release-draft`   | Protect both the initial draft lookup and the staging job. Both need `contents: write`, which also permits publication. The lookup checks push access and passes only reserved draft tags to the read-only planner.                                                        |
| `release-nightly` | Publishes verified scheduled builds only. Restrict to `main` and leave off manual approvals for unattended runs.                                                                                                                                                           |
| `release`         | Require a release owner to approve on-demand publication and manual promotions. Prevent self-review where available.                                                                                                                                                       |
| `release-cloud`   | Require production approval. Restrict Google workload identity to this repository, workflow, environment and `main`. Set repository variables `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_RELEASE_SERVICE_ACCOUNT` for cloud deployment.                                     |

Set the repository Actions secret `GEMINI_API_KEY` to enable LLM-generated release notes in the `plan` job (optional: set repository variable `WERK_RELEASE_NOTES_MODEL` to override `gemini-4-neon`). If unset or unavailable, releases fall back to the commit list.

For unattended nightlies, `release-signing` and `release-draft` also need to run without a manual reviewer. Review changes to workflows, packaging and release scripts carefully. Draft and publish jobs use the short-lived `GITHUB_TOKEN`. No `RELEASES_REPO_TOKEN` is needed. Signing and build jobs have read-only repository access. Only the cloud job can obtain a Google identity.

### Sign Windows builds

Azure Artifact Signing signs Windows releases as **n8n GmbH**. Microsoft keeps the key, and GitHub stores no secret for it: the Windows job signs in to Azure with its own short-lived GitHub identity. Pull request builds can't sign and stay unsigned.

| Azure resource      | Name                                                              |
| ------------------- | ----------------------------------------------------------------- |
| Subscription        | n8n Labs                                                          |
| Signing account     | `n8n-signing`, West Europe, Basic plan (5,000 signatures a month) |
| Certificate profile | `n8n-windows`, Public Trust                                       |
| App registration    | `werk-release-signing`, which can sign with that profile only     |

[`sign-win.mjs`](../apps/desktop/scripts/sign-win.mjs) signs the files that have no signature yet. Postgres and Microsoft files keep their own. The job then installs the app and fails if Windows rejects any signature.

Installed apps accept updates only from the `publisherName` in [`electron-builder.signed.yml`](../apps/desktop/electron-builder.signed.yml). Never ship an unsigned Windows release after a signed one, and keep that publisher if the certificate changes. Otherwise those apps stop updating until people reinstall.

## Rehearse and launch

Keep `WERK_NIGHTLY_RELEASES` unset. The default manual operation signs and notarizes a real Mac build and signs a real Windows build at the source version, builds Linux and tests the staged CLI. It skips source map uploads, drafts, tags, cloud and publication. Actions keeps build artifacts for seven days.

```sh
gh workflow run release.yml --repo bernajaber/boxy --ref main -f operation=rehearse
```

Inspect the rehearsal artifacts. Use a [reviewed release](#prepare-a-reviewed-release) to stop at a draft before the first publication under this workflow. With a stable Boxy release already available, `pnpm release:now` proceeds to the `release` environment for approval in the same run.

## Enable nightlies

Once an on-demand build passes [public delivery](#verify-public-delivery) and upgrade checks, set the [repository Actions variable](https://github.com/bernajaber/boxy/settings/variables/actions) `WERK_NIGHTLY_RELEASES` to `true`. To pause future nightlies, remove it or set it to `false`. On-demand dispatches remain available.

The [schedule](../.github/workflows/release.yml) follows Berlin local time, including daylight saving changes. GitHub can delay scheduled runs. The planner checks the first-parent history of `main` and can select an earlier successful push while newer work is still testing or has failed. It checks CI again for that exact commit. If relevant changes exist and no newer push has passed, the run fails before signing.

Nightlies skip a missing first native release, a pending reviewed proposal, a duplicate commit or no net changes to the desktop, CLI, shared packages, patches, dependency files or notices. Changes confined to the server, website, CI, root docs, READMEs or tests can wait. Bundled Markdown skills and prompts count as product changes. On-demand runs can ship changes outside that filter.

## Prepare a reviewed release

Use this optional path for curated public notes, minor or major releases, an explicit version or a [combined deployment](#cloud-run). Start a clean branch at freshly fetched `origin/main`. Your `gh` login needs push access to Boxy so preparation can detect all drafts, including during a dry run. Write public Markdown highlights outside the checkout, using `###` for subheadings. Pass `--notes` or set `WERK_RELEASE_NOTES` to the file path.

```sh
pnpm release:prepare --dry-run --notes /path/to/highlights.md
pnpm release:prepare --notes /path/to/highlights.md
```

1. Optionally pass `minor`, `major` or `X.Y.Z` in place of the default patch. Review and submit only `apps/desktop/package.json`, `apps/desktop/release.json` and `apps/desktop/CHANGELOG.md`. The manifest records the base commit, previous release and target. Refresh the proposal if `main` advances before merge.
2. Commit the three files together in **one commit**. Fold any corrections into that commit before submitting. CI checks the same commit that `prepared` will read. After merge, a pending proposal reserves its version and pauses automatic releases. Run the command below to build that reviewed commit. If a later version has shipped, prepare a fresh proposal.
3. [Publish the verified draft](#publish-a-draft) after inspection.

```sh
gh workflow run release.yml --repo bernajaber/boxy --ref main -f operation=prepared
```

`pnpm release --desktop-only`, `pnpm release --mac-only` and `pnpm release:mac` are desktop preparation aliases.

## Publish a draft

For a reviewed proposal or a recovered draft, check the original Release run summary, draft, public notes, signed app and all staged files. Check the Mac installer aliases, update ZIP and blockmap, Linux AppImage and alias, Windows installer and update metadata, updater manifests and CLI tarballs. Record the **original Release build run ID** from the Actions URL, the draft ID and hashes. Set `BUILD_RUN` to that original run ID.

```sh
gh workflow run release.yml --repo bernajaber/boxy --ref main \
  -f operation=publish -f build_run="$BUILD_RUN"
```

The workflow rechecks the original build, CI and draft. Approve the `release` environment in Actions. Publication creates the `vX.Y.Z` tag at the tested SHA, makes the release stable and latest, and verifies its ID. Leave the hidden receipt at the end of the release body intact.

### Rehearse a Mac upgrade from a shipped version

Use an isolated Apple Silicon Mac account. Download the previous signed Boxy ZIP and the `desktop-mac` artifact from the original Release build run (both signed with `com.bernajaber.boxy` and your `APPLE_TEAM_ID`). Keep the candidate ZIP with its `latest-mac.yml` and blockmap. Use absolute paths and set `APPLE_TEAM_ID` to your 10-character Apple Developer Team ID for signature verification.

```sh
APPLE_TEAM_ID="$APPLE_TEAM_ID" pnpm --filter @n8n-werk/desktop e2e:update \
  --from-zip "$PREVIOUS_ZIP" --to-zip "$CANDIDATE_ZIP"
```

This checks both signatures, the new embedded repository, download from a local server, restart, the version on disk and a marker in the temporary profile. The live GitHub discovery and Settings checks below still apply.

## Verify public delivery

The [download check](../.github/workflows/release-delivery.yml) runs after publication. It verifies anonymous access to the Atom feed, latest release, Settings notes, tag, manifests, installers and payloads against the release receipt. To verify the latest release locally, use the numeric release ID from the publish summary. This check applies to releases made by this workflow. The earlier migration build shipped without a receipt or Linux files.

```sh
RELEASE_ID="$RELEASE_ID" node scripts/release-delivery.mjs
# Retry the current latest release in Actions
gh workflow run release-delivery.yml --repo bernajaber/boxy --ref main
```

## Existing installs

Upstream Werk migration history: [Werk v0.1.97](https://github.com/n8n-io/werk/releases/tag/v0.1.97) shipped the same Mac and CLI files on [the old feed](https://github.com/n8n-io/werk-releases/releases/tag/v0.1.97). That migration history applies to upstream n8n Werk installs; Boxy releases publish only on `bernajaber/boxy`.

The immutable v0.1.95 tag predates a rewrite of the README and docs. For that release alone, the planner validates the GitHub tag and finds the corresponding commit on main with identical files outside the README and docs. It uses that commit for change detection and release notes.

Test both update steps from an older Mac install with `WERK_UPDATE_FEED` and `LOOP_UPDATE_FEED` unset. Check that the app reaches v0.1.97, then the latest Werk release, restarts and retains its profile and Settings notes.

## Cloud Run

Boxy desktop releases leave `WERK_COMBINED_RELEASES` unset and skip Cloud Run deployment. The Cloud Run and GKE commands below belong to the upstream n8n server deployment pipeline (whose defaults still target n8n infrastructure) and are not used for Boxy desktop releases.

`pnpm release:cloud` or `pnpm release --cloud-only` dispatches a protected deployment of tested `main`. Use `--dry-run` to preview it. Cloud-only deployments do not change the desktop version, tags or downloads. The legacy GKE path still requires explicit `--cloud-only --target=gke` and runs locally.

`pnpm release --notes /path/to/highlights.md` prepares a combined release. Follow the [reviewed release steps](#prepare-a-reviewed-release) with that command, then dispatch `prepared` and `publish`. Leave `WERK_COMBINED_RELEASES` unset until the cloud owner has tested migrations, compatibility with both client versions and recovery on disposable Postgres. When `WERK_COMBINED_RELEASES` is set to `true`, `release`, `nightly` and combined `publish` runs all deploy Cloud Run at the release SHA before publishing the desktop release, recording the revision and digest in the release receipt. The job records the previous revision, deploys an image by digest at the desktop SHA and verifies serving traffic, health, OAuth metadata and the client API challenge. See [GCP operations](../infra/gcp/README.md).

## Recover safely

- **Partial draft or failed upload** — Dispatch recovery within seven days using the original Release build run ID. It checks the original evidence and uploads missing files. Only `recover` can delete and replace an expected, empty `starter` placeholder on the matching draft. It stops on duplicate names, unexpected files or incorrect hashes. Inspect the draft and dispatch `publish` separately. Avoid Actions' **Re-run jobs** button.
- **Promotion interrupted** — Repeat `publish` with the same ID. A matching live release is verified without rebuilding or republishing. A failed cloud check leaves the draft unpublished. Startup can migrate the database, so check schema compatibility before directing traffic back to the recorded revision. After rollback, retrying `publish` checks the existing revision against the commit's image digest in Artifact Registry and verifies readiness before restoring traffic. Health and compatibility checks run again before desktop publication.
- **Failed build before staging** — Fix the error and start a new release. With no reserved draft or tag, the next nightly can retry the same version.
- **Expired evidence, conflicting files or superseded proposal** — Prepare a higher reviewed version. Keep public tags and shipped files immutable. For broken client updates, restore access at the embedded URL and ship a higher signed fix.

```sh
gh workflow run release.yml --repo bernajaber/boxy --ref main \
  -f operation=recover -f build_run="$BUILD_RUN"
```
