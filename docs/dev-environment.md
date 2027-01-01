# Boxy Development Environment

Boxy uses a hybrid development workflow: warm local Macs serve as the primary environment for daily desktop UI and macOS checks, while clean Linux VMs (such as `boat.dev` sandboxes) run parallel non-UI backend, CLI, and Bubblewrap sandbox workloads.

## Pinned Tooling and Container Sizing

- **Node.js**: pinned to `24.23.0` in [`.node-version`](../.node-version) (matching [`.github/actions/setup/action.yml`](../.github/actions/setup/action.yml) and Boxy CI).
- **pnpm**: pinned to `12.4.2` via `packageManager` in [`package.json`](../package.json).
- **Devcontainer**: [`.devcontainer/devcontainer.json`](../.devcontainer/devcontainer.json) declares:
  - `image`: `docker.io/library/node:24-bookworm`
  - `hostRequirements`: `4` CPUs and `8gb` memory so cloud sandboxes provision enough RAM for 5 GiB TypeScript and Vite build heaps (`NODE_OPTIONS=--max-old-space-size=5120`)
  - `customizations.infinitary.tart.linux`: `ghcr.io/cirruslabs/ubuntu:24.04`

## Quick Start

From the repository root, run the doctor directly with Node. It checks the current environment without installing workspace dependencies, even on a fresh checkout:

```sh
node scripts/dev-env.mjs doctor
node scripts/dev-env.mjs doctor --json
```

For a CLI-only setup on a fresh checkout, run the bootstrap directly with Node:

```sh
node scripts/dev-env.mjs bootstrap --scope=cli
```

This installs the root development tools, the CLI, and its transitive workspace dependencies. It does not install dependencies for the desktop or server apps. The old `pnpm env:doctor` and `pnpm env:bootstrap` aliases have been removed because pnpm can install the entire workspace before running a script.

Other scopes are available when needed:

```sh
node scripts/dev-env.mjs bootstrap --scope=core
node scripts/dev-env.mjs bootstrap --scope=host
node scripts/dev-env.mjs bootstrap --scope=sandbox
node scripts/dev-env.mjs bootstrap --scope=desktop
node scripts/dev-env.mjs bootstrap --scope=full
```

How `scripts/dev-env.mjs` behaves across environments:

- **Offline-first frozen install**: runs `pnpm install --frozen-lockfile --offline` first (reusing the local pnpm store in ~0.3 s on warm worktrees) and automatically falls back to online `pnpm install --frozen-lockfile` on clean VMs.
- **Non-login shell binary fallback**: automatically searches Homebrew (`/opt/homebrew/bin`), Nix profiles, and Corepack (`corepack pnpm`) when `pnpm` is missing from `PATH`.
- **Automatic `@vscode/ripgrep` resolution**: locates `rg` on `PATH` or from the workspace's bundled `@vscode/ripgrep` and prints the `PATH` export command when needed.
- **Opt-in Linux OS packages (`--with-os-deps`)**: default bootstrap is strictly unprivileged and only reports missing `bubblewrap`, `pt_BR.UTF-8` (`locales`), and `xvfb`. Pass `--with-os-deps` on Ubuntu/Debian when you want `apt-get` and `locale-gen pt_BR.UTF-8` to install them on demand.

## Mac vs. boat.dev Routing Rules

Keep local Macs on Automatic as the default environment, and route workloads by platform fidelity and memory headroom:

| Workload                                                                     | Primary Environment       | Notes                                            |
| ---------------------------------------------------------------------------- | ------------------------- | ------------------------------------------------ |
| Desktop UI (`apps/desktop`), `verify-werk`, macOS Tray, `Boxy.app` packaging | Local Mac                 | Requires native macOS windowing and Electron GUI |
| macOS Seatbelt sandbox and APFS case-insensitive concurrency tests           | Local Mac                 | Native `/usr/bin/sandbox-exec` (~0.37 s)         |
| Parallel `cli`, `core`, `host`, `mcp`, `protocol`, `server` tasks            | `boat.dev` (Linux x86_64) | Preserves local Mac RAM for Electron builds      |
| Linux Bubblewrap sandbox tests (`@n8n-werk/sandbox`)                         | `boat.dev` (Linux x86_64) | Native Linux `bwrap` execution                   |
| Full 9-check merge matrix, Ubuntu AppArmor & AppImage smoke                  | GitHub Boxy CI            | Free on public repo (~161 s total)               |

## Cost Model

| Environment                            | Sizing           | Active Rate | Idle / Stopped | Typical 40-Min Task      |
| -------------------------------------- | ---------------- | ----------- | -------------- | ------------------------ |
| Local Macs (warm worktree pool)        | 24 GiB RAM       | $0.00 / h   | $0.00 / h      | $0.00 (2.1 s warm setup) |
| `boat.dev` small (CLI / unit suites)   | 2 vCPU / 4 GiB   | $0.018 / h  | $0.00 / h      | $0.012                   |
| `boat.dev` default (5 GiB build heaps) | 4 vCPU / 8 GiB   | $0.036 / h  | $0.00 / h      | $0.024                   |
| GitHub Boxy CI (9 merge checks)        | Standard runners | $0.00       | $0.00          | $0.00 (~161 s)           |

At $0.024 per 40-minute 4 vCPU / 8 GiB task, a $10.00 monthly `boat.dev` budget covers roughly 416 Linux tasks while files inside each task VM persist across idle stops at $0/h.

## 6-Layer Test-Fidelity Matrix

Across Boxy's 574 test files, 394 run natively on Linux `boat.dev` and 180 desktop/macOS files anchor on Macs:

| Layer                                                                              | File Count         | Local Mac        | `boat.dev` (Linux)                 | GitHub Boxy CI |
| ---------------------------------------------------------------------------------- | ------------------ | ---------------- | ---------------------------------- | -------------- |
| 1. Static gates (`brand`, `lint`, `boundaries`, `typecheck`, `scripts/*.test.mjs`) | 11                 | Full (~20.5 s)   | Full                               | Full           |
| 2. Core packages (`cli`, `core`, `host`, `mcp`, `protocol`, `server`)              | 368                | Full             | Full                               | Full           |
| 3. Linux Bubblewrap sandbox & `pt_BR.UTF-8` locale tests                           | 15                 | Skipped          | Native (optional `--with-os-deps`) | Full           |
| 4. macOS Seatbelt & APFS case-insensitive concurrency                              | Included in 180    | Native (~0.37 s) | Skipped                            | macOS job      |
| 5. Desktop renderer, Electron UI & `verify-werk`                                   | 180 (with layer 4) | Native           | Unit only                          | macOS job      |
| 6. Ubuntu AppArmor & FUSE AppImage smoke                                           | CI smoke           | None             | Needs `sudo`                       | Full           |

## Verifiable Readiness Criteria

1. `.node-version` pins `24.23.0`, and `node scripts/dev-env.mjs doctor --json` reports Node, pnpm, memory, and ripgrep in under 1 second without installing workspace dependencies.
2. `.devcontainer/devcontainer.json` requests 4 vCPU and 8 GiB memory so 5 GiB TypeScript and Vite builds do not run out of memory.
3. Pooled Mac worktrees complete offline frozen-lockfile installation in under 3 seconds with a clean Git status.
4. `node scripts/dev-env.mjs bootstrap --scope=cli` completes scoped frozen installation and ripgrep wiring in under 15 seconds on clean Ubuntu 24.04.
5. `node scripts/dev-env.mjs doctor` explicitly marks Seatbelt, Bubblewrap, `pt_BR.UTF-8`, Xvfb, and `werkctl` as `ready`, `missing`, or `unsupported`.
6. Local static checks finish in under 25 seconds, backed by the nine free GitHub Boxy CI checks in about 161 seconds.
