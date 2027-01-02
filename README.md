<div align="center">
  <img src="docs/assets/readme-icon.svg" alt="Boxy logo" width="96">

  <h1>Boxy</h1>

  <p>A desktop app for working with AI agents on your code and your everyday tasks.</p>
</div>

![A Boxy thread where the agent added a page to a project](docs/assets/readme-app.png)

You describe what you need in a thread. The agent reads your files, makes the change, and shows you what it did so you can review it before you commit. Threads, settings and project data stay on your computer; what an agent needs for its work goes to the model provider you choose.

Boxy is a personal fork of [n8n Werk](https://github.com/n8n-io/werk), by n8n Labs. It is not made or supported by n8n.

> [!NOTE]
> Boxy is at an early stage. There is no download yet, so you run it from source.

## What you can do

- **Choose your model.** Use Anthropic, OpenAI, Gemini, other providers or a local model.
- **Review the work.** See the changed files, get a guided walkthrough, or ask an agent to check a branch.
- **See ideas, not just text.** Agents can show diagrams and clickable prototypes in the thread, and you can comment directly on them.
- **Run work side by side.** Give each task its own git worktree so changes do not get mixed up.
- **Automate routines.** Create bots that run on a schedule or when something happens, while Boxy is open.
- **Keep context.** Save preferences and project facts, and search past threads.
- **Extend it.** Connect tools through MCP, write reusable skills, or add your own panels with mods.

Tasks, Projects, Board and Mods are on by default. Optional features such as Cloud and Voice control stay off by default and can be toggled in **Settings > Feature flags**.

## Run it

You need [Git](https://git-scm.com), [Node.js](https://nodejs.org) 24 or later and [pnpm](https://pnpm.io/installation) 12. Development happens on a Mac with Apple silicon.

```sh
git clone https://github.com/bernajaber/boxy.git
cd boxy
pnpm install
pnpm desktop
```

When the app opens, connect a model and choose a project folder.

### Local macOS app bundle and `boxy` CLI

To build a local ad-hoc `Boxy.app` for daily use (no Apple Developer ID or notarization required, using `~/Library/Application Support/Boxy`):

```sh
pnpm desktop:package:mac
```

Pass `--install` to copy `Boxy.app` into `/Applications` (or `--install-dir ~/Applications`), then open **Settings > Terminal > Shell** to install `/usr/local/bin/boxy` on your `PATH`. To launch a detached local build without packaging a `.app`, run `pnpm desktop:stable` (each build writes an immutable snapshot under `apps/desktop/.stable/runs/`; only remove old snapshots offline once both Boxy stable and any `desktop:stable` launcher/build have stopped and remain stopped until deletion finishes, or when an inactive checkout is torn down).

### Ubuntu 24.04 and later

Ubuntu 24.04 and later restrict unprivileged user namespaces, which the Chromium sandbox requires for AppImages. If you install Boxy with `scripts/install-linux.sh`, it offers to add a per-app AppArmor profile using `sudo`.

If you skipped the prompt or run a downloaded AppImage directly, point `APP` to the exact executable you launch — `~/.local/bin/boxy` (from `scripts/install-linux.sh`) or your AppImage path (such as `./Boxy-0.1.96-linux-x86_64.AppImage` or `./Boxy-linux-x86_64.AppImage`) — and add a profile for that file only:

```sh
# Replace with the path to your downloaded AppImage if you launch it directly.
APP=$(readlink -f "$HOME/.local/bin/boxy")
if [ ! -f "$APP" ]; then
  echo "Boxy executable not found: $APP" >&2
else
  NAME="boxy-$(printf '%s' "$APP" | cksum | cut -d' ' -f1)"
  case "$APP" in
    *[\"*?@^{}\[\]]*) echo 'Move the executable to a path without "*?@^{}[] characters.' >&2 ;;
    *) printf 'abi <abi/4.0>,\ninclude <tunables/global>\n\nprofile %s "%s" flags=(unconfined) {\n  userns,\n  include if exists <local/%s>\n}\n' "$NAME" "$APP" "$NAME" \
        | sudo tee "/etc/apparmor.d/$NAME" >/dev/null &&
        sudo apparmor_parser -r "/etc/apparmor.d/$NAME" ;;
  esac
fi
```

## How it differs from n8n Werk

- **Separate data.** Boxy has its own data folders, so you can keep both apps installed. It starts empty and does not import your n8n Werk threads.
- **No usage data sent to n8n.** Telemetry and the feedback form are off.
- **Its own updates.** Boxy looks for new versions in this repository, not in n8n's.

- **Own MCP OAuth clients.** You can configure your own local OAuth `client_id` / `client_secret` for Google, Slack, GitHub, HubSpot and Asana in **Settings > MCP > OAuth clients** (stored locally on your desktop and never synced). Generic OAuth MCP servers use dynamic client registration with local Boxy metadata (independent of `n8n-loop-*.run.app`).

Optional n8n-hosted services:

- **Shared MCP sign-in fallback.** If you do not configure your own OAuth client for Google, Slack, GitHub, HubSpot or Asana, Boxy can fall back to n8n's shared sign-in service (where Google and Slack accept only n8n accounts).
- **Cloud mode.** Off by default; still points to n8n's service. Leave it off for local daily use.

## Work on Boxy

Make each change on its own branch and open a pull request. Run the main checks first:

```sh
pnpm lint
pnpm typecheck
pnpm test
```

To bring in new work from n8n Werk, follow the single canonical runnable recipe in [docs/upstream-sync.md](docs/upstream-sync.md) starting from clean `main` (requires `node scripts/brand.mjs --check` passing on `main` first).

Open a PR for review and merge manually using **Create a merge commit** (never squash, no auto-merge, and no Linear writes). Many internal names still say `n8n-werk` on purpose, because renaming them would make these merges harder.

## License

[Apache 2.0](LICENSE). The original work is copyright n8n GmbH.
