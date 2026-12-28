---
name: prototype
description: Build interactive prototypes and static offline renders of real desktop renderer components (Tailwind theme, Monaco, mocked window.n8nWerk) or standalone HTML pages for show_page with dir. Overrides the built-in prototype skill for this repo.
---

# Previewing desktop UI

Fidelity rules:

- **Real components only, including neighbours.** Never redraw existing app chrome (fake composers, sidebars, rail, source control panel, or phone frames). If your component sits next to another part of the app, import that real component, or boot the real `<App />` using `landing-screens/mock.ts` when the change spans layout or navigation.
- **No demo scaffolding inside the frame.** No raw hex colours, no in-page theme toggles, and no `"Scenario / Option"` header bars. Use `pages: [{file, label, width?}]` on `show_page` for variants, use Tailwind theme tokens, and set `width` on each page entry when previewing a narrow surface (e.g. a sidebar or mobile sheet) so it doesn't float in a `1280×800` void.
- **Inspect the screenshot `show_page` returns.** If anything looks clipped, misaligned, or unlike the real app, fix it and call `show_page` again with the same `group` (same-turn retries replace the previous one cleanly).

1. Make a folder `.boxy/pages/<thread>/<name>/` and copy `vite.config.mts` from this skill into it.
2. Add `src/index.html` (a `#root` div, `html, body, #root { height: 100% }`, and `<script type="module" src="./main.tsx">`).
3. Add `src/mock.ts` and `src/main.tsx`:
   - In `mock.ts`, set `window.n8nWerk` to a mock with just the calls the components make (see `src/shared/ipc.ts`
     for names and result types). Return promises, with a short `setTimeout` so loading states show. Include the
     plain values from `src/preload/index.ts` too, e.g. `platform: "darwin"` (a Proxy must return it as a string,
     not a function).
   - Make `import "./mock"` the **first** import in `main.tsx`. ES imports run before the file's body, so a mock
     assigned in `main.tsx` itself is too late for any module that reads `window.n8nWerk` while loading, and every
     page fails with "Cannot read properties of undefined".
   - `import "@/styles/index.css"`, call `applyTheme()` from `@/lib/theme`, and render the real components inside
     `<TooltipProvider>`. Wrap in `<div data-sidebar="open" className="group/app flex h-full flex-col">` when using
     the rail or sidebar.
   - Realistic data: a small tsx script can call main-process modules (e.g. `apps/desktop/src/main/github.ts`) and
     write a `fixture.json` next to the config; run it with `pnpm exec tsx <script>` from `apps/desktop`.
4. Build from `apps/desktop`: `pnpm exec vite build --config ../../.boxy/pages/<thread>/<name>/vite.config.mts`.
5. show_page loads the page out of sight and reports script errors, missing styles and the rendered text. For a
   closer look before showing it (which classes compute, the body font), from `apps/desktop`:
   `pnpm exec electron --no-sandbox --user-data-dir=$TMPDIR/preview-check ../../.agents/skills/prototype/check.cjs <abs out dir> [page.html]`.
   It loads the page the way Boxy does (custom scheme, same CSP, sandboxed frame) and prints the stylesheets,
   whether `.flex` elements compute to `display: flex`, the body font, and errors. `flex count 0` or `display=block`
   means the Tailwind utilities are missing.
   Vite doesn't typecheck. To check the preview against the real components' props, give it a `tsconfig.json` that
   extends `apps/desktop/tsconfig.web.json` with `baseUrl` at `apps/desktop` and paths for `@/*`, `react`
   (`./node_modules/@types/react`), `@n8n-werk/protocol` (`../../packages/protocol/src/index.ts`) and `*`
   (`./node_modules/*`). Run `npx tsc -p <that tsconfig> | grep pages` from `apps/desktop`.
6. Call `show_page` (via `call_tool` in the `display` namespace) with `dir` set to `.boxy/pages/<thread>/<name>/out`. A shown card is a snapshot: rebuilding
   afterwards doesn't change it, so show it again.

Whole app: to preview the real `<App />` (window bar, rail, sidebar, transcript), mock `window.n8nWerk` as a `Proxy`:
known calls return fixtures, `on*` calls store the listener and return an unsubscribe, anything else rejects. Push
`onSessionChanged`/`onWorkspaceChanged` from `openThread`/`newThread` so sidebar clicks navigate (see `landing-screens/mock.ts` for a full-app mock). For variants, give each page its own
html with a `data-variant` attribute and list them in `build.rollupOptions.input`.

Screenshots: `landing-screens/` holds a whole-app mock with one page per
shot (chat, approval, settings, usage, context). Copy it into a preview's `src/`, list the pages in the config's
`build.rollupOptions.input`, build, then from apps/desktop run
`pnpm exec electron --no-sandbox --force-device-scale-factor=2 --user-data-dir=$TMPDIR/shoot ../../.agents/skills/prototype/shoot.cjs <abs out dir> <abs png dir> chat approval settings usage context`.
It saves 2880×1800 PNGs and prints each page's text, so you can check what rendered.

If `pnpm exec` fails with "create the temporary package manager install directory" (the agent's sandbox), run the
same tools without pnpm from `apps/desktop`: `node --import tsx <script>`, `npx vite build --config …`,
`npx electron …`. A fixture script kept in the preview folder sits outside the workspace packages, so import
workspace code by relative path (`../../../../packages/core/src/index.ts`, and zod from
`packages/core/node_modules/zod/index.js`) rather than by package name. Agent sessions in fixture scripts need
`policy: "yolo"`, or a write waits forever for approval.

Proposed UI inside the real app: swap single modules where the app imports them, with a `resolveId` plugin
(`enforce: 'pre'`) that matches the importer's path and the import id, and returns the preview's own file; the
wrapper imports the real module and re-exports it with changes. Vite's alias runs before it, so `@/…` ids arrive
already turned into absolute paths: match both forms. A walkthrough panel above dialogs needs `z-[60]`.

Proposed behaviour inside real components (a few lines changed, not a whole module): a `transform` plugin
(`enforce: 'pre'`) that string-replaces exact snippets in the real files and throws when one is missing, gated at
runtime by the page's `data-variant`, so one build serves "Today" and "Proposed". React fires a `<details>`'
`onToggle` for nested `<details>` too: check `e.target === e.currentTarget`.

## Before and after (screenshots for a PR)

Build one preview twice from the same working tree, so no second checkout or Electron instance is needed:

```sh
cd apps/desktop
CFG=../../.boxy/pages/<thread>/<name>/vite.config.mts
pnpm exec vite build --config $CFG                       # after  -> out/
PREVIEW_OUT=out-before PREVIEW_STRIP='/features/changes/source-control.tsx:^\s*showCounts=\{showLineCounts\}\n' \
  pnpm exec vite build --config $CFG                     # before -> out-before/
```

`PREVIEW_OUT` must be `out` or start with `out-`, because the build empties that folder; the config rejects anything else.
`PREVIEW_STRIP=<file suffix>:<regex>` deletes the matching lines from that one real source file, so design the change
behind a small prop or flag whose call sites the regex can remove (the change's own diff is the guide). When the
change can't be stripped that way, build "before" in a worktree of `main` instead. Then call `show_page` with
`dir: '.boxy/pages/<thread>/<name>'` (the preview folder itself, not its `out/`) and
`pages: [{file: 'out-before/index.html', label: 'Before', width}, {file: 'out/index.html', label: 'After', width}]`.

Self-loading panels: mock the host calls the real component makes, not the component. `examples/source-control/` renders the
real `<SourceControl>` (file rows with line counts) from fixtures: `mock.ts` answers `getBranchLog`,
`getStagedChanges`, `getUnstagedChanges`, `getSettings` and resolves anything else to null; `main.tsx` passes a stub
`GitActions`. Copy it to `<name>/src/`. A mock that lacks `getSettings` fails with "Cannot read properties of null
(reading 'theme')". Fixtures should cover a range: large counts, additions-only, deletions-only, new and deleted files.

Notes: the preview has no network, so remote images (avatars) fall back to initials. Bare imports in the preview's
own files resolve from the renderer's dependencies through the config's `resolve-from-desktop` plugin.
