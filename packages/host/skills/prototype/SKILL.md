---
name: prototype
description: Show how an app, screen or component looks or behaves by building a page from the project's real components with fake data, and showing it with show_page and dir. Use proactively whenever proposing UI or UX options to compare, mocking up a screen, after making a visible UI change, or for a designed HTML page, in any project and stack.
---

A prototype is a page you build into a folder and show with `show_page`'s `dir` (called via `call_tool` in the tool catalog's `display` namespace), live in the chat, for the user to open full size and try. Use it when seeing or clicking through something helps more than describing it: a UI you built or changed, design options to compare, a richer explanation that needs the project's own components, or a designed page the user asked for.

- Don't wait to be asked when a visual makes the answer clearer. When proposing UI or UX options, build a quick prototype of each option to compare instead of only describing them in text or asking if the user wants one. After making a visible UI change, show a working prototype so the user can inspect and try it directly. Prefer it to ASCII art or long tables. Don't use it for changes with no visible effect.
- For a diagram of code, architecture or data, use a canvas instead (the canvas skill): you write it as HTML, it needs no build, and it appears inside your reply.
- When the user asks for an HTML page or visual, something to share or open outside the chat, or names a design guideline or brand, write a free-form page of your own: a layout made for the story (steps to click through, before and after, what the model sees next to what the code does) rather than generic boxes and arrows. Plain HTML with its own CSS is fine.

## Start from what the project already knows

A project can override this built-in skill with its own `.agents/skills/prototype/SKILL.md` recipe. Before working out a new build setup, also check whether the project already has an older `.agents/skills/preview/SKILL.md` recipe and follow it if present rather than creating a duplicate. If the project has neither yet, work out how it builds as below, and once a prototype builds and looks right, save how you did it as `.agents/skills/prototype/SKILL.md` in the project (with `name: prototype` and a description in its frontmatter, plus the build config, providers, fakes, fixtures and check script it uses) so later prototypes are quick. Tell the user you added it.

## Where to build

Build each prototype into its own folder in this thread's pages folder, which the context gives, with an index.html. That folder is this thread's and is kept out of git. `show_page` only shows what's there: it serves the folder in a sandbox without network access, so root-relative asset paths work but nothing outside the folder loads. Web workers and WebAssembly built into the folder run too; shared workers and service workers don't.

## Render the real thing

- **Match the real app pixel-for-pixel.** A prototype for an existing app should be indistinguishable from the real app: same real components, real CSS/theme pipeline, exact root `<html>`/`<body>` theme classes and CSS variables, real fonts, icons, spacing, and layout. Never approximate an existing screen with hand-written HTML/CSS or generic mockups when the project's real UI can be imported and rendered.
- Render the project's real components with fake data rather than redrawing them, whatever the stack. Work out how this project renders first: read its build config, root stylesheet/theme setup, and entry point.
- Never redraw existing neighbouring app chrome (fake sidebars, navbars, composers, headers, or phone frames). If a component sits next to another part of the app, import that real part or boot the app shell around it.
- Keep the frame free of demo scaffolding: no in-page scenario headers, variant tab bars, theme toggles, or raw hex colour tables. Use `pages: [{file, label, width?}]` on `show_page` for variants, use the project's own theme tokens, and set `width` on each page entry when showing a narrow surface (a sidebar, sheet or card) so it doesn't float in an oversized empty window.
- Build with the project's own tools through `run_script` (`sh`): its bundler and config, its CSS pipeline (Tailwind, Sass…), Storybook, or plain HTML for a quick mockup. Reuse the config (load it and change only the entry and output) so its aliases, styles and plugins apply. Don't start the app or its dev server; build static files.
- Wrap components in the same providers the entry sets up (router, store, translations, theme, data client), or boot the whole app. When it has stories (Storybook, Ladle, Histoire), start from those.
- Fake only what's outside the UI, where the app reaches it: its network calls (answer fetch, XHR and sockets from fixtures in the page), IPC or app globals, env vars, auth. Shape the data like the real thing: from the API's types or spec, the project's test fixtures, or responses read from a running instance.
- Style pages with the design source the user gave first: when they link a guideline or brand site, fetch it and use its real tokens (colours, type, spacing, motifs) from its pages or CSS, and say where they came from. Without one, use the project's own design system (its CSS, tokens and fonts) so they look like the app.
- When the project has no design of its own, don't make one up per page. Look in memory for a saved design (search `design`, the project's entries and then the user's). If there's none, ask the user with ask_user which design system they'd like (one they name or link, or a known one such as Linear, Stripe, GitHub or Vercel), then remember it with the memory tool under topic `design` (scope `project`, or `user` when they want it everywhere) with its tokens and what it feels like, so every later page matches.

## Keep at it until it renders

`show_page` loads every page out of sight before the user sees it and reports script errors, a blank page, files that didn't load, requests blocked for having no network, and missing styles, along with the rendered text and a screenshot of the page. A page with problems is held back the first time, so the user doesn't see a broken try: fix what it reports and call `show_page` again with the same group. Even when there are no script errors, inspect the attached screenshot carefully against how the real app actually looks - check fonts, theme colours, borders, icons, spacing, and surrounding chrome. If anything looks generic, clipped, misaligned, unstyled, poorly framed, or even slightly different from the real app, fix it and call `show_page` again with the same group (the superseded try in the same turn is hidden from the user). Don't settle for a "close enough" or hand-drawn imitation, and don't stop at the first failed build; when a part can't run offline, stub it and say what you stubbed.

## Showing it

- To compare options, build one page per version, the current one first, and pass them as `pages: [{file, label, width?}]` (e.g. `[{file: "index.html", label: "Current"}, {file: "option-b.html", label: "B: labels", width: 280}]`). The user can choose one, and their pick comes as a message.
- When you revise a prototype after feedback, show it again with the same group (it defaults to the title). It becomes the next iteration: the chat shows the newest, and the user can flip back to earlier ones.
- A shown page is a snapshot: rebuilding the folder doesn't change it; show it again.
