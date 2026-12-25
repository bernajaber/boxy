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
4. If the mod is `disabled`, call `werk_mods` with `action: "enable"` and `id` (for user mods; workspace mods require user approval in Settings → Mods).
5. Smoke-test any RPC handler with `werk_mods` `action: "rpc"` (`id`, `method`, `payload`).
6. Verify any panel or rail page with `werk_mods` `action: "check"` (`id`, optional `kind`, `slotId`). This validates ViewSpec slots and inspects staged HTML slots for JS errors, 404 assets, CSP violations, and captures a PNG screenshot — no need to spin up a throwaway localhost server.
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
- `permissions`: declare everything the mod uses — **enforced at runtime**. Valid values: `ui.slots`, `browser.open`, `workspace.read`, `mcp.read`, `agent.tools`, `threads.events`, `threads.deliver`, `threads.draft`, `threads.prompt`, `threads.approvals`, `threads.attachments`, `bots.read`, `bots.events`, `bots.prompt`, `network`.
- `settings`: optional array of declarative settings (`type: "string" | "number" | "boolean" | "select"`) rendered automatically in **Settings → Mods** and read via `ctx.settings.get(key)` / `ctx.settings.onChange(fn)`.
- `mcp` (optional, used with `mcp.read`): object mapping connected MCP server names to arrays of allowed read-only tool names (or `["*"]` for all read-only tools on that server), e.g. `{"google-calendar": ["list_events", "list_calendars"]}`. Non-read-only tools are always blocked at runtime.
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

- `ctx.storage`: `get(key)`, `set(key, val)`, `delete(key)`, `all()`
- `ctx.secrets`: `get(key)`, `has(key)`
- `ctx.settings`: `get(key)` (stored value or manifest default), `all()`, `onChange(fn)` (fires live when the user edits settings in Settings → Mods, without restarting the mod)
- `ctx.tools.register({name, description, inputSchema?, readOnly?, run})` (needs `agent.tools`): register first-class agent tools exposed in the tool catalog under namespace `mod:<modId>` (callable via `find_tools`/`call_tool` and `run_script`'s `call('mod:<id>', name, args)`; `readOnly: true` runs without approval, mutating tools follow the thread's approval policy)
- `ctx.rpc.handle(method, fn)`: register an RPC handler (callable from UI slots, regular threads, and bots via `werk_mods` `action: "rpc"` — pair with `ctx.extendBotPrompt` to tell a bot which mod id, method, and payload shape to call)
- `ctx.emit(event, data?)`: push a live update to mounted UI slots (automatically re-renders declarative `render()` panels and delivers to `window.n8nWerkMod.onEvent` in HTML slots)
- `ctx.ui`:
  - `registerPanel({id, title, icon?, badge?, order?, when?, render? | htmlFile? | renderHtml?})`: also listed on the New artefact page, under From mods
  - `registerRailPage({id, title, icon?, badge?, order?, render? | htmlFile? | renderHtml?})`
  - `registerCommand({id, title, subtitle?, icon?, group?, run})`: also what a key can run. A mod can't take keys itself; with Vim-style navigation on, the user gives the command one in `keymap.json` (Settings → Editor → Keyboard): `"map": {"Space m r": "mod:<mod id>/<command id>"}`
  - `registerThreadMenu({id, label, icon?, run})`: a thread's right-click menu
  - `registerWorkspaceMenu({id, label, icon?, run})`: the workspace's ••• menu; `run` gets `{projectId, workspacePath}`
  - `registerSourceControlMenu({id, label, run})`: the menu beside Commit in Source Control, without an icon; `run` gets `{projectId, threadId?, branch?}`. For the folder, use `ctx.threads.workspaceDirs(threadId)`, since a thread can work in a worktree. It can't stop or change a commit
  - `setThreadBadge(threadId, {id?, label, icon?, tone?, tooltip?} | null)`: on the thread's sidebar row and its board card. The sidebar has room for one, the most urgent by `tone`, then "+2", so keep labels short
  - `setStatusPill(id, {slot, label, detail?, icon?, tone?, rpcMethod?, rpcPayload?} | null)`
  - `setComposerBanner(id, {text, detail?, icon?, tone?, threadId?, action?: {label, rpcMethod, rpcPayload?}} | null)`: a message above the message box, for something that needs the user now. Clear it with `null` once it's dealt with; the button doesn't clear it. The method receives `rpcPayload` with `threadId` and `projectId` added.
  - `notify({id?, title, detail?, tone?, durationMs?, action?: {label, rpcMethod, rpcPayload?}})`: show a native toast notification (works anytime, including timers and event hooks)
  - `openThread(threadId)`, `openFile(path, {line?, column?}?)`, `openPanel(panelId)`, `openRailPage(pageId)`: navigate the window (only while handling a command, menu item, or RPC call)
  - `confirm({title, message?, confirmLabel?, cancelLabel?, destructive?})` → `Promise<boolean>`, `pick({title, message?, placeholder?, options})` → `Promise<string | null>`, `prompt({title, message?, placeholder?, defaultValue?, confirmLabel?})` → `Promise<string | null>`: native interactive dialogs (only while handling a command, menu item, or RPC call)
- `ctx.workspace`: `projects()` (id, name, dirs), `threads(projectId?)` (id, title, projectId, branch, running, updatedAt)
- `ctx.mcp` (needs `mcp.read` + `mcp` map in `mod.json`): `servers()` (status + allowed read-only tools for declared servers), `status(server)` (`{name, state, signedIn, error?, tools}` — `state` is `'not-configured'` if the server isn't set up in Werk), `call(server, tool, args?, {timeoutMs?, signal?})` (direct read-only tool call reusing Werk's OAuth session, returns `{ok, text, structuredContent?, needsAuth?, error?}`), `onChange(fn)` (fires when MCP connection/auth status changes)
- `ctx.onThreadEvent(fn)`, `ctx.onTurnFinished(fn)`, `ctx.onBotEvent(fn)`, `ctx.extendBotPrompt(fn)`, `ctx.extendThreadPrompt(fn)` (needs `threads.prompt`: injects dynamic context into threads)
- `ctx.bots`: `all()`, `get(id)`, `ofThread(threadId)`, `deliver(threadId, {text, attachments?, external?})`
- `ctx.threads`: `events(threadId)`, `running(threadId)`, `owner(threadId)`, `respondApproval(threadId, msg)`, `saveAttachment(threadId, input)`, `workspaceDirs(threadId)`, `draft({prompt, projectId?, threadId?})` (needs `threads.draft`: opens a new thread's page with `prompt` in its box; the user reads, edits and sends it, so it runs with their usual model and access. Pass the command/menu `context.threadId` to open it where that thread works, or a `projectId` for that workspace's main checkout. Only works while handling a command, menu item or RPC call. It returns nothing, as no thread exists until the user sends. Does nothing in the CLI)
- `ctx.log`: `info(...)`, `warn(...)`, `error(...)`

## Choosing between ViewSpec and sandboxed HTML

- **Prefer declarative `render(context)` (ViewSpec)** for compact status panels, KPIs, lists, and action buttons — it matches Boxy's native chrome automatically. Buttons invoke mod RPC via element-level `on: {press: {action: 'rpc', params: {method: '...', payload: ...}}}`.
- **Use `htmlFile: 'panel.html'` or `renderHtml(context)`** when you need custom layouts, dense multi-pane dashboards (like a tmux-style sidebar or interactive controls), or live streaming updates without full re-renders.
  - **Local static assets work out of the box**: relative paths like `<link rel="stylesheet" href="styles.css">`, `<script src="app.js">`, or `<img src="assets/logo.webp">` are served from the mod's folder (relative to `htmlFile`, or the mod root for `renderHtml`). Keep CSS, JS, and images in separate files instead of inlining giant monoliths or base64-encoding images into JSON. (`mod.json`, `.ts`/`.tsx` files, the host entrypoint, dot-files, and `node_modules` are never served to the iframe.)
  - Boxy injects `window.n8nWerkMod` (with `window.n8nLoopMod` kept as a legacy alias) with:
    - `window.n8nWerkMod.context` (`{projectId, threadId, workspacePath, branch}`)
    - `await window.n8nWerkMod.rpc(method, payload)`
    - `await window.n8nWerkMod.openBrowserTab(url)` requires `browser.open`. Use it on a user action: it opens or focuses a tab in the current local desktop thread using the signed-in browser session without another prompt. Only HTTP(S) URLs on `localhost`, `127.0.0.1` or `[::1]` without credentials are accepted. Feature-detect the method and handle navigation errors.
    - `window.n8nWerkMod.onEvent((event, data) => { ... })`
  - Style using Boxy's injected CSS variables so light and dark themes work automatically: `--color-canvas`, `--color-floor`, `--color-surface`, `--color-surface-soft`, `--color-ink`, `--color-muted`, `--color-muted-ink`, `--color-muted-soft`, `--color-hairline`, `--color-hairline-soft`, `--color-primary`, `--color-on-primary`, `--color-accent`, `--color-accent-ink`, `--color-success-ink`, `--color-success-soft`, `--color-warning-ink`, `--color-warning-soft`, `--color-error-ink`, `--color-error-soft`, `--font-sans`, `--font-mono`. Never hardcode light-only or dark-only colours.

## Runtime & Sandbox Constraints

- **Iframe sandbox & CSP**: HTML slots run inside `<iframe sandbox="allow-scripts allow-forms">` with CSP `default-src rokura-preview: data: blob: 'unsafe-inline' 'unsafe-eval'`. Direct `fetch()` calls to external URLs from the HTML iframe are blocked — do all network/API calls in `host.ts` and expose them via `ctx.rpc.handle(...)`.
- **Storage**: Because the iframe has an opaque origin, `localStorage` and `sessionStorage` are in-memory shims that reset on reload. Persist state in `host.ts` with `ctx.storage`.
- **Keyboard shortcuts**: Keys work inside a focused HTML iframe as normal DOM events. Global app shortcuts require `ctx.ui.registerCommand` (and optional user bindings in `keymap.json`).
- **Writing files to `userDir`**: The personal mods folder (`<userDir>`, e.g. `~/Library/Application Support/n8n Werk/mods/`) is outside the workspace shell sandbox, so shell commands like `cp` or `mkdir` into it may be blocked or prompt for approval. Prefer `fs.write` / `fs.edit` to create and update files in `<userDir>/<id>/`.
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
