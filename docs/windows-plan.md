# Windows & WSL 2 Support Plan

## Architecture

1. **One native Windows x64 Electron app (default for all users)**:
   - Packaged as a per-user NSIS installer (`perMachine: false`, installs to `%LOCALAPPDATA%\Programs\Boxy`, no UAC prompts on update; currently unsigned on Boxy—see [releases.md](releases.md#windows-builds-unsigned-on-boxy)), auto-updated via `electron-updater` (`latest.yml` + `.blockmap`).
   - Windows ARM64 runs via x64 emulation until `embedded-postgres` ships a `windows-arm64` binary.
2. **One native Windows host for all app state**:
   - Postgres, threads, bots, memory, MCP servers, credentials (`safeStorage`/DPAPI), and settings live in one host—never split between Windows and WSL.
3. **Generalized `PlaceMachine` per worktree/place**:
   - Build directly on `packages/host/src/worktrees/place-machine.ts` rather than inventing a separate mode or reloading the window:
     - `{ kind: 'local' }` — this computer (macOS, Linux, or Windows)
     - `{ kind: 'wsl', distro: string }` — a WSL 2 distro on this Windows computer
     - `{ kind: 'cloud', os?: 'linux' | 'macos' }` — a remote/cloud machine
   - Consolidate the 5 place-scoped capabilities (`git`, `sandbox`, `fs/search`, `watch`, `pty`) behind `PlaceMachine` so WSL 2 and future remote runtimes (including remote macOS) are clean providers with zero branching in feature code.
   - **WSL 2 only (no WSL 1)**: Detect distros via `WSL_UTF8=1 wsl.exe -l -v`, filter `docker-desktop*`, and guide WSL 1 users to `wsl --set-version <distro> 2` or native Windows mode.
   - **UX clarity**: Show a subtle runtime badge (e.g. `Ubuntu · WSL 2`, matching `Cloud`) on workspaces, worktrees, and terminal tabs; auto-intercept `\\wsl.localhost\<distro>\...` into WSL 2; steer `/mnt/<drive>` paths toward native Windows.

## Maintainability Patterns (macOS + Linux + Windows + WSL 2)

1. **Centralize OS primitives**: Keep recurring OS differences in `packages/host/src/platform.ts` (`ipcEndpoint`, `mergeEnv`, `pathsEqual`, `killProcessTree`, `rmSyncWithRetry`, `openExternalCommand`) and `apps/desktop/src/renderer/src/lib/paths.ts` instead of scattering `process.platform` checks.
2. **Capabilities over OS checks in UI**: Drive UI differences from a typed `PlatformCapabilities` object rather than `platform === 'darwin'`.
3. **Pure Windows/WSL unit tests on every PR**: Parameterize path, env, and parser helpers by platform so Windows regressions are caught on macOS/Linux CI in milliseconds.
4. **Reuse Linux modules for the WSL 2 worker**: Wrap the existing Linux `localGit`, `ripgrep`, `packages/sandbox/src/bubblewrap.ts`, and `dir-watch` behind a thin `wsl.exe` stdio RPC entrypoint (`~/.n8n-werk/wsl-worker/<version>`, bundled Node/rg/bwrap, login-shell `PATH`, no `systemd` requirement).
5. **Declarative packaging & CI**: Platform-scoped steps in `apps/desktop/scripts/after-pack.mjs`, unified manifest in `scripts/release-assets.mjs`, and mirrored CI actions (`.github/actions/appimage`, `.github/actions/windows`).

## Phased Rollout

- **Phase 1 (Implemented on `feat/windows-support`)**: Core native Windows fixes (Named Pipe IPC, Postgres PID recovery & case-insensitive schema, `git` `windowsHide` + `core.longpaths`, `taskkill /T /F` process-tree kills, `windowsVerbatimArguments`, OAuth `rundll32` launch, `after-pack.mjs` Postgres unpack + `node-pty` pruning, `titleBarOverlay` + `window-bar.tsx` caption padding, PowerShell default shell, renderer path helpers, `scripts/release-win.mjs`, and `.github/actions/windows`).
- **Phase 2 (Unsigned Release Wiring & Optional Future Signing)**: Ship unsigned Windows NSIS builds (`sign: 'false'` in `release.yml`), run `scripts/release-win.mjs` and `scripts/smoke-win.mjs` (silent NSIS install, spaces/Unicode profile path, Postgres restart persistence, `node-pty`, and `Uninstall Boxy.exe` verification), and wire unsigned Windows assets into `release.yml`, `scripts/release-assets.mjs`, `scripts/release-delivery.mjs`, and `scripts/release-plan.mjs`. Boxy signing (e.g. a future Boxy publisher/certificate) is optional and separate from current unsigned releases.
- **Phase 3 (Automatic WSL 2 Workspaces — closes #219)**: Consolidate `PlaceMachine`, implement WSL 2 distro discovery + `\\wsl.localhost` interception + `WslPlaceMachine` over `wsl.exe` stdio, and add one nested-virtualization Windows runner for automated WSL 2 CI smoke tests.
- **Phase 4 (Native Windows Parity)**: Prototype & validate an AppContainer + Job Objects sandbox backend against real `git`/`node`/`pnpm` workloads, add Windows port scanning (`Get-NetTCPConnection` + `Win32_Process`), `werk.cmd` CLI shim, and `winget` manifest.
  - **Embedded Postgres password**: macOS and Linux give the bundled local Postgres a random password at each start and set it through `postgres --single` (`WINDOWS_PG_PASSWORD` / `resetSuperuserPassword` in `packages/host/src/data/pg/local-pg.ts`), so a same-user process cannot read a login the app leaves around. Windows still uses a fixed password: `postgres.exe` refuses to run under the elevated token CI and some installs carry, and single-user mode there needs a restricted-token launcher that disables the Administrators and Power Users SIDs (as `initdb.exe`/`pg_ctl.exe` do). Build that launcher, then drop the Windows branch so Windows also gets the random password.
