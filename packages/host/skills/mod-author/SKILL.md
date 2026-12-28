---
name: mod-author
description: Build, edit, reload, and debug Boxy mods (custom sidebar panels, icon-rail pages, status pills, composer banners, thread badges/menus, Cmd+K commands, bot integrations, and automations). Use whenever the user asks to create, customize, or fix a Boxy mod or custom UI panel/sidebar.
---

A **mod** is a folder containing a `mod.json` manifest and a `host.ts` entrypoint (plus optional HTML files for custom UI). No build step or `package.json` is needed — Boxy strips TypeScript types and loads `host.ts` directly on Node.

## Workflow (on-demand reload, no file watcher)

1. Call `werk_mods` (in the tool catalog's `werk` namespace) with `action: "list"` first. This gives you the exact `userDir` path on this machine and lists existing mods, their ids, folders, statuses, and errors.
2. Create or edit files in:
   - **User mod** (personal, active across all workspaces): `<userDir>/<id>/`
   - **Workspace mod** (shared in a repo): `<workspace>/.boxy/mods/<id>/` (legacy `.n8n-loop/mods/<id>/` is also scanned; stays in `needs-review` until the user approves it in Settings → Mods).
3. Call `werk_mods` with `action: "reload"` (and optional `id`) right after writing or editing files. Boxy rescans disk, hot-reloads changed or previously errored mods, and returns the live status, registered UI slots, and any load/runtime error.
4. If the mod is `disabled`, call `werk_mods` with `action: "enable"` and `id` (optionally pass `workspaceIds: ["<id>", ...]` to scope to specific workspaces, or `null` for all workspaces; workspace mods require user approval in Settings → Mods).
5. Smoke-test any RPC handler with `werk_mods` `action: "rpc"` (`id`, `method`, `payload`).
6. Verify any panel, rail page, or artefact tab with `werk_mods` `action: "check"` (`id`, optional `kind: "panel" | "rail" | "artifact"`, `slotId`, `theme: "dark" | "light" | "both"`, and interactive `steps: [{click?, fill?, waitFor?, eval?}]`). It wires a live RPC bridge to your mod's real `ctx.rpc` handlers, waits for initial RPCs to settle, runs any interactive steps, checks for JS/asset errors, and captures dark/light PNG screenshots — never spin up a throwaway localhost server.
7. Read runtime logs and HTML iframe errors with `werk_mods` `action: "logs"` (`id`, optional `limit`, `clear`) instead of adding temporary debug RPC methods.
8. Once verified, you can open a rail page or panel directly for the user with `werk_mods` `action: "open"` (`id`, optional `kind`, `slotId`). If reload, RPC, check, or logs report an error, fix the file and reload again in the same turn.

## Manifest (`mod.json`)

```json
{
  "id": "rig-panel",
  "name": "Local n8n Rig",
  "description": "Start, stop, and inspect local n8n instances from a sidebar panel.",
  "icon": "terminal",
  "group": "Workspace",
  "host": "host.ts",
  "permissions": ["ui.slots", "workspace.read"],
  "secrets": [
    {
      "key": "API_TOKEN",
      "label": "API token",
      "placeholder": "Optional token",
      "required": false
    }
  ]
}
```

- `id`: lowercase kebab-case (`/^[a-z0-9][a-z0-9-]{0,63}$/`).
- `icon`, here and on every panel, rail page, command, menu item, badge, pill and banner: any Lucide icon's kebab-case name from lucide.dev/icons (e.g. `git-branch`, `chart-line`, `tree-palm`). A name Lucide doesn't have shows a generic blocks icon.
- `permissions`: declare everything the mod uses — **enforced at runtime**. Valid values: `ui.slots`, `browser.open`, `workspace.read`, `mcp.read`, `mcp.write`, `agent.tools`, `threads.events`, `threads.deliver`, `threads.draft`, `threads.create`, `threads.prompt`, `threads.approvals`, `threads.attachments`, `bots.read`, `bots.events`, `bots.prompt`, `bots.triggers`, `tasks.read`, `tasks.write`, `network`.
- `settings`: optional array of declarative settings (`type: "string" | "number" | "boolean" | "select"`) rendered automatically in **Settings → Mods** and read via `ctx.settings.get(key)` / `ctx.settings.onChange(fn)`.
- `mcp` / `mcpSlots` (optional, used with `mcp.read` and optional `mcp.write`):
  - Prefer portable `mcpSlots` (`[{id, label, match?: ["n8n"], required?, multiple?, tools?: ["*"], write?: true}]`) over hardcoded personal server names so the mod can be shared cleanly as a `.werkmod` bundle.
  - `mcp` also accepts static server maps or `{"*": ["*"]}` for dynamic discovery. Mutating MCP tools require `mcp.write` and automatically prompt the user for approval via Werk's native confirm dialog.
- `secrets`: keys must match `/^[A-Z][A-Z0-9_]{0,63}$/`. **Never** ask the user to paste secrets into chat or hardcode them in files. Declare them in `mod.json`, read them via `ctx.secrets.get('KEY')`, and tell the user to enter them in **Settings → Mods** (where they are stored encrypted).

## Host entrypoint (`host.ts`)

Export a default object with `onStart(ctx)` and optional `onStop()`. Always clean up timers, child processes, and subscriptions in `onStop()`. Standard Node built-ins (`node:child_process`, `node:fs`, `node:path`, `fetch`, etc.) are available.

```ts
export default {
  async onStart(ctx) {
    // Persistent key-value state (scoped to this mod)
    const saved = ctx.storage.get('count') ?? 0;
    ctx.storage.set('count', saved);

    // RPC methods callable from ViewSpec buttons, sandboxed HTML, or werk_mods
    ctx.rpc.handle('ping', async payload => {
      ctx.emit('updated', {at: Date.now()});
      return {ok: true, payload};
    });

    // Right/bottom sidebar panel tab
    ctx.ui.registerPanel({
      id: 'main',
      title: 'Rig',
      icon: 'terminal',
      when: 'always', // 'always' | 'thread' | 'git'
      render: async context => ({
        title: 'Local n8n Rig',
        icon: 'code',
        spec: {
          root: 'stack',
          elements: {
            stack: {type: 'Stack', props: {}, children: ['stats', 'btn']},
            stats: {
              type: 'Stats',
              props: {
                items: [{label: 'Status', value: 'Running', tone: 'good'}],
              },
            },
            btn: {
              type: 'Button',
              props: {label: 'Refresh'},
              on: {
                press: {action: 'rpc', params: {method: 'ping'}},
              },
            },
          },
        },
      }),
    });

    // Status pill in 'windowbar' | 'composer' | 'sidebar-footer' | 'bots'
    // ('bots' is the Bots overview, which only people who show Bots in the rail have)
    ctx.ui.setStatusPill('status', {
      slot: 'windowbar',
      label: 'n8n :5678',
      detail: 'Click to ping',
      icon: 'terminal',
      tone: 'good', // 'neutral' | 'good' | 'warn' | 'bad'
      rpcMethod: 'ping',
    });

    // Cmd+K command
    ctx.ui.registerCommand({
      id: 'refresh',
      title: 'Refresh Rig Status',
      icon: 'terminal',
      run: async () => {
        ctx.emit('updated', {at: Date.now()});
      },
    });
  },
  onStop() {
    // Clean up intervals, watchers, or child processes here
  },
};
```

## Available `ctx` API

- `ctx.storage`: `get(key)`, `set(key, val)`, `delete(key)`, `all()`, `forWorkspace(workspaceId)` (isolated per-workspace storage bucket)
- `ctx.secrets`: `get(key)`, `has(key)`
- `ctx.settings`: `get(key, workspaceId?)` (workspace override → global value → manifest default), `all(workspaceId?)`, `forWorkspace(workspaceId)`, `onChange((changed, workspaceId?) => ...)` (fires live when the user edits global or per-workspace settings in Settings → Mods, without restarting the mod)
- `ctx.tools.register({name, description, inputSchema?, readOnly?, run})` (needs `agent.tools`): register first-class agent tools exposed in the tool catalog under namespace `mod:<modId>` (callable via `find_tools`/`call_tool` and `run_script`'s `call('mod:<id>', name, args)`; `readOnly: true` runs without approval, mutating tools follow the thread's approval policy)
- `ctx.rpc.handle(method, fn)`: register an RPC handler (callable from UI slots, regular threads, and bots via `werk_mods` `action: "rpc"` — pair with `ctx.extendBotPrompt` to tell a bot which mod id, method, and payload shape to call)
- `ctx.triggers` (needs `bots.triggers`): expose custom events that bots can subscribe to as triggers (discoverable in Bot Settings and via `werk_bots` `action: "events"`):
  - `ctx.triggers.register({id, label, description?, fields?: [{key, label, any?, options?: [{value, label}], projects?}], example?})`: register an event type (returns an unregister callback).
  - `ctx.triggers.emit(eventId, {summary, details?: [{label, value}], fields?: Record<string, string>, threadId?})`: fire a registered event to all matching bot triggers (rate-limited to 60/min per mod).
- `ctx.emit(event, data?)`: push a live update to mounted UI slots (automatically re-renders declarative `render()` panels and delivers to `window.n8nWerkMod.onEvent` in HTML slots)
- `ctx.ui`:
  - `registerPanel({id, title, icon?, badge?, order?, when?, surfaces?, railPage?, render? | htmlFile? | renderHtml?})`: right/bottom sidebar panel (set `railPage: '<pageId>'` to scope a contextual right sidebar panel to a full-page rail view). It shows beside regular threads only; pass `surfaces: ['thread', 'bot']` to show it in bot chats too, next to Requests and Folders, or `['bot']` for bot chats alone. `context.threadId` is the bot's conversation there; `ctx.bots.ofThread(threadId)` (needs `bots.read`) says which bot
  - `registerRailPage({id, title, icon?, badge?, order?, leftSidebar?, headerActions?, render? | htmlFile? | renderHtml?})`: full-page rail view with optional native left sidebar (`leftSidebar: {mode: 'nav', nav: {title?, searchPlaceholder?, headerActions?, sections}}` or custom ViewSpec/HTML slot), live `ctx.ui.setRailSidebar(pageId, nav | null)`, `ctx.ui.setRailHeaderActions(pageId, actions)`, and embedded native Werk threads via `ctx.ui.setRailThread(pageId, threadId | null)`
  - `registerArtifact({id, title, description?, icon?, order?, when?, render? | htmlFile? | renderHtml?})`: thread-scoped center artefact tab listed on the New artefact page, splittable side-by-side with Chat, openable with parameterized instances via `ctx.ui.openArtifact(artifactId, {title?, instanceKey?, params?, split?})`
  - `registerCommand({id, title, subtitle?, icon?, group?, run})`: also what a key can run. A mod can't take keys itself; with Vim-style navigation on, the user gives the command one in `keymap.json` (Settings → Editor → Keyboard): `"map": {"Space m r": "mod:<mod id>/<command id>"}`
  - `registerThreadMenu({id, label, icon?, run})`: a thread's right-click menu
  - `registerWorkspaceMenu({id, label, icon?, run})`: the workspace's ••• menu; `run` gets `{workspaceId, workspacePath}` (`projectId` is also provided as a deprecated alias)
  - `registerSourceControlMenu({id, label, run})`: the menu beside Commit in Source Control, without an icon; `run` gets `{workspaceId, threadId?, branch?}` (`projectId` is also provided as a deprecated alias). For the folder, use `ctx.threads.workspaceDirs(threadId)`, since a thread can work in a worktree. It can't stop or change a commit
  - `setThreadBadge(threadId, {id?, label, icon?, tone?, tooltip?} | null)`: on the thread's sidebar row and its board card. The sidebar has room for one, the most urgent by `tone`, then "+2", so keep labels short
  - `setStatusPill(id, {slot, label, detail?, icon?, tone?, workspaceId?, rpcMethod?, rpcPayload?} | null)` (pass `workspaceId` to target a single workspace)
  - `setComposerBanner(id, {text, detail?, icon?, tone?, threadId?, workspaceId?, action?: {label, rpcMethod, rpcPayload?}} | null)`: a message above the message box, for something that needs the user now (pass `threadId` or `workspaceId` to target it). Clear it with `null` once it's dealt with; the button doesn't clear it. The method receives `rpcPayload` with `threadId` and `workspaceId` added (`projectId` is also mirrored for backwards compatibility).
  - `notify({id?, title, detail?, tone?, durationMs?, action?: {label, rpcMethod, rpcPayload?}})`: show a native toast notification (works anytime, including timers and event hooks)
  - `openThread(threadId)`, `openFile(path, {line?, column?}?)`, `openPanel(panelId)`, `closePanel()`, `openRailPage(pageId)`, `openArtifact(artifactId, opts?)`, `openExternal(url)` (always the user's default browser, cross-platform — never shell out to `/usr/bin/open`; for a link the user clicks, use a real link or a view's `open` action, which follow their "Open web links in" setting)
  - `confirm({title, message?, confirmLabel?, cancelLabel?, destructive?})` → `Promise<boolean>`, `pick({title, message?, placeholder?, options})` → `Promise<string | null>`, `prompt({title, message?, placeholder?, defaultValue?, confirmLabel?})` → `Promise<string | null>`: native interactive dialogs (only while handling a command, menu item, or RPC call)
- `ctx.workspace`: `workspaces()` / `list()` (id, name, dirs; legacy alias `projects()`), `threads(workspaceId?)` (id, title, workspaceId, branch, running, updatedAt), `enabledIds()` (`string[] | null`, `null` = all workspaces), `isEnabled(workspaceId)`, `onEnabledChange((ids: string[] | null) => ...)`
- `ctx.mcp` (needs `mcp.read`, plus `mcp.write` for approval-gated writes): `servers()`, `slot(slotId)` (resolves server names bound to a portable `mcpSlots` entry), `status(server)`, `call(server, tool, args?, {timeoutMs?, signal?})`, `listResources(server)`, `readResource(server, uri)`, `onChange(fn)`
- `ctx.onThreadEvent(fn)`, `ctx.onTurnFinished(fn)`, `ctx.onBotEvent(fn)`, `ctx.extendBotPrompt(fn)`, `ctx.extendThreadPrompt(fn)` (needs `threads.prompt`: injects dynamic context into threads)
- `ctx.bots`: `all()`, `get(id)`, `ofThread(threadId)`, `deliver(threadId, {text, attachments?, external?})`
- `ctx.threads`: `events(threadId)`, `running(threadId)`, `owner(threadId)`, `respondApproval(threadId, msg)`, `saveAttachment(threadId, input)`, `workspaceDirs(threadId)`, `create({title?, workspaceId?, groupKey?, modelId?, mcpServers?, systemPrompt?})` (needs `threads.create`), `listMine(groupKey?)`, `draft({prompt, workspaceId?, threadId?, modelId?, mcpServers?})` (defaults to the most recent workspace when `workspaceId`/`threadId` are omitted; legacy `projectId` also accepted) (needs `threads.draft`: opens a new thread's page with `prompt` in its box; the user reads, edits and sends it, so it runs with their usual model and access. Pass the command/menu `context.threadId` to open it where that thread works, or a `workspaceId` for that workspace's main checkout. Only works while handling a command, menu item or RPC call. It returns nothing, as no thread exists until the user sends. Does nothing in the CLI)
- `ctx.tasks` (needs `tasks.read`, plus `tasks.write` for mutations; linked `thread.summary` requires `threads.events`): `list(filter?)`, `get(id)`, `forThread(threadId)`, `create(input)` (`runInLoop` is rejected; use `ctx.threads.create` + `ctx.tasks.linkThread`), `update(id, patch)`, `linkThread(taskId, threadId)`, `unlinkThread(taskId)`, `onChange(fn)`
- `ctx.log`: `info(...)`, `warn(...)`, `error(...)`

## Choosing between ViewSpec and sandboxed HTML

- **Prefer declarative `render(context)` (ViewSpec)** for compact status panels, KPIs, lists, and action buttons — it matches Boxy's native chrome automatically. Buttons invoke mod RPC via element-level `on: {press: {action: 'rpc', params: {method: '...', payload: ...}}}`. For a web link, use `on: {press: {action: 'open', params: {url: 'https://...'}}}`: it opens where the user's "Open web links in" setting says (default browser, tab, or side by side with the chat).
- **Use `htmlFile: 'panel.html'` or `renderHtml(context)`** when you need custom layouts, dense multi-pane dashboards (like a tmux-style sidebar or interactive controls), or live streaming updates without full re-renders.
  - **Local static assets work out of the box**: relative paths like `<link rel="stylesheet" href="styles.css">`, `<script src="app.js">`, or `<img src="assets/logo.webp">` are served from the mod's folder (relative to `htmlFile`, or the mod root for `renderHtml`). Keep CSS, JS, and images in separate files instead of inlining giant monoliths or base64-encoding images into JSON. (`mod.json`, `.ts`/`.tsx` files, the host entrypoint, dot-files, and `node_modules` are never served to the iframe.)
  - Boxy injects `window.n8nWerkMod` (with `window.n8nLoopMod` kept as a legacy alias) with:
    - `window.n8nWerkMod.context` (`{workspaceId, threadId, workspacePath, branch}` — `projectId` is also mirrored for backwards compatibility)
    - `await window.n8nWerkMod.rpc(method, payload)`
    - `await window.n8nWerkMod.openBrowserTab(url)` requires `browser.open`. Use it on a user action: it opens or focuses a tab in the current local desktop thread using the signed-in browser session without another prompt. Only HTTP(S) URLs on `localhost`, `127.0.0.1` or `[::1]` without credentials are accepted. Feature-detect the method and handle navigation errors.
    - `window.n8nWerkMod.onEvent((event, data) => { ... })`
  - **Web links just work**: write `<a href="https://...">` with no click handler and no `browser.open`. A click or Enter opens it where the user's "Open web links in" setting says, like a link in the chat; a modifier key, middle click or `download` uses their default browser. Only absolute http(s) addresses without credentials open, and only after a real press in your frame: one press opens one link, and `link.click()` from a timer or event is refused (logged in the frame's console). To handle a click yourself, call `event.preventDefault()`. `#anchors` and relative links stay in your frame.
  - **Built-in Werk UI Kit & Lucide icons**: HTML slots automatically include `.werk-btn`, `.werk-btn-primary`, `.werk-btn-ghost`, `.werk-btn-danger`, `.werk-input`, `.werk-select`, `.werk-textarea`, `.werk-card`, `.werk-badge`, `.werk-tabs`, `.werk-tab`, `.werk-modal`, `.werk-empty`, `.werk-skeleton`, `.werk-kbd`, plus `window.n8nWerkMod.icon(name, {size?})` and `<werk-icon name="workflow"></werk-icon>` — no need to bundle giant icon packs or hand-roll basic form chrome.
  - Style using Boxy's injected CSS variables so light and dark themes work automatically: `--color-canvas`, `--color-floor`, `--color-surface`, `--color-surface-soft`, `--color-surface-card`, `--color-surface-strong`, `--color-ink`, `--color-body`, `--color-muted`, `--color-muted-soft`, `--color-hairline`, `--color-hairline-soft`, `--color-hairline-strong`, `--color-primary`, `--color-on-primary`, `--color-attention-ink`, `--color-selected`, `--color-danger`, `--color-success-ink`, `--color-success-soft`, `--color-info-ink`, `--color-info-soft`, `--color-warning-ink`, `--color-warning-soft`, `--color-error-ink`, `--color-error-soft`, `--radius-xs`, `--radius-control`, `--radius-card`, `--radius-pill`, `--font-sans`, `--font-mono`. Never hardcode light-only or dark-only colours.

## Runtime & Sandbox Constraints

- **Iframe sandbox & CSP**: HTML slots run inside `<iframe sandbox="allow-scripts allow-forms">` with CSP `default-src werk-preview: data: blob: 'unsafe-inline' 'unsafe-eval'`. Direct `fetch()` calls to external URLs from the HTML iframe are blocked — do all network/API calls in `host.ts` and expose them via `ctx.rpc.handle(...)`.
- **Storage**: Because the iframe has an opaque origin, `localStorage` and `sessionStorage` are in-memory shims that reset on reload. Persist state in `host.ts` with `ctx.storage`.
- **Keyboard shortcuts**: Keys work inside a focused HTML iframe as normal DOM events. Global app shortcuts require `ctx.ui.registerCommand` (and optional user bindings in `keymap.json`).
- **Writing files to `userDir`**: The personal mods folder (`<userDir>`, e.g. `~/Library/Application Support/Boxy/mods/`) is outside the workspace shell sandbox, so shell commands like `cp` or `mkdir` into it may be blocked or prompt for approval. Prefer `fs.write` / `fs.edit` to create and update files in `<userDir>/<id>/`.
- **Multi-file reloads**: `werk_mods` `action: "reload"` tracks sibling `.ts`/`.js`/`.json` files in the mod folder and force-restarts the mod when `id` is passed.

## Good practices

- Use a composer banner sparingly and a status pill for everything else. Only one banner shows at a time across all mods: the most urgent `tone` first, then one for the open thread. A dismissed banner stays away until its `text` or `tone` changes, or it is cleared and set again, so put changing numbers in `detail`. Set `threadId` when it's about one thread. Banners don't show in bot chats or while the thread has merge conflicts.
- Keep `host.ts` resilient: wrap shell/CLI calls in `try/catch` with timeouts so a missing binary shows a clear status message instead of throwing (mods auto-disable after 3 unhandled errors in a row from the same panel, method or handler).
- Answer quickly: `render`/`renderHtml` has 5 seconds, and `rpc`, command and menu handlers have 30. For longer work, start it, return, and report progress with `ctx.emit` or a status pill. A menu item or command that takes more than a moment shows a notice while it runs and can't be started twice; turning the mod off ends the wait.
- The app shows the mod's name beside its menu items and in front of its errors, so leave it out of labels and messages.
- Labels, titles, details and tooltips must be plain text, and `rpcPayload` and `ctx.emit` data plain data (no functions). Long text is shortened. An item that can't be shown is left out, and `werk_mods` `action: "list"` shows why under `error`.
- Per mod: 3 status pills per slot, 20 composer banners, 3 badges per thread, 10 panels, 5 rail pages, 10 items per menu, 50 commands.
- When running local CLIs (e.g. `rig`, `git`, `docker`), prefer `execFile` over `exec` with shell interpolation.
- After editing a mod, always call `werk_mods` `action: "reload"` and verify `status === "active"` before reporting back to the user.
