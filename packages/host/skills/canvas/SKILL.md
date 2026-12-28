---
name: canvas
description: Explain code, data or architecture with a picture inside your reply, using show_page and html, instead of prose or ASCII art. Use for a diagram, a sequence, a chart of numbers, current vs proposed, an annotated walkthrough, or any visual you design for the question. Also says how to find, ask for and save the design every page in a project follows. Not for how an app or screen looks; that's the prototype skill.
---

A canvas is a page you write as HTML and show with `show_page`'s `html` (called via `call_tool` in the tool catalog's `display` namespace). It appears inside your reply as part of it: no card, no title bar, no background of its own, as wide as the text (about 770px) and as tall as what it holds. It follows the app's light or dark mode and the design saved for the project. The user can open it full size in a tab.

## Make the page for the question

There is no template. Decide what this question needs and build that.

- The page carries what prose can't: the picture. Your reply carries the explanation around it. So don't put a title, an intro or a list of takeaways on the page that your reply says anyway; a page that is one clear diagram is a good page. Add text on the page only where it has to sit next to the thing it describes (a label, a caption for a step, a note on a number).
- Pick the form that fits, combine them, or invent one: boxes and arrows for how things connect, a sequence for who calls whom, a chart for numbers, two pictures for before and after, a table, an annotated piece of code, a timeline. The kit's helpers below cover the common ones well. When they don't fit, write your own HTML, CSS and SVG; you can express anything a web page can.
- Be accurate. Explore first, and base every box, arrow, step and number on what you read or measured. Never invent data for a chart; say where the numbers came from. Give boxes the real file path (`path`) so the user can open it. For codebase architecture, map layers and key modules first (path, line count, one-line role), use one `groups` entry per layer, mark cyclic or backwards dependencies with `issue: true`, and trace one concrete flow as `steps`.
- Keep it readable at the chat's width. A left-to-right diagram fits about four boxes across; use `direction: "tb"`, shorter labels, or two pictures when there's more.
- Is it a screen, component, layout or control of an app? Then it's not a canvas, even a quick one: load the prototype skill, build it, and show it with `dir`.
- Keep your reply short: say what the picture shows and what to do about it. To revise a page, call `show_page` again with the same `group`.

## The design: find it once, save it, stay consistent

Every page in a project should look like it belongs to the same family. `show_page`'s result says which design styled the page. Settle it the first time it matters, then it's automatic:

1. Look in memory first: search `design` (topic `design`), the project's entries and then the user's. If a design is saved there and the result says the page was styled with the default, pass it as `theme` once.
2. Otherwise get it from the project. The app looks through the project's stylesheets by itself and the result names the file it used; check that it picked the right one. When it found nothing, or missed the font or the dark colours, read the project's design source yourself: its CSS custom properties, Tailwind theme, theme files, the UI library's theme, its fonts and corner radius, for light and dark.
3. When the project has no design of its own (a backend, a script, a new repo), ask the user with ask_user which design system they'd like their pages in: Boxy's own (the default), Linear, Stripe, GitHub, Vercel, or one they name or link. Ask once, when they care about how a page looks or you're about to show a second one; don't hold up a first quick diagram for it.
4. Save it in both places, so nobody has to work it out again:
   - Pass it as `theme` on the next `show_page`: a named style, or the tokens as hex colours (`primary`, `surface`, `ink`, `muted`, `hairline`, `danger`, `radius`, `font`, and `dark` with the dark-mode colours). The app keeps it for the project and applies it to every later page there.
   - Remember it with the memory tool under topic `design`: scope `project` when it's this project's own design, scope `user` when it's the look the user wants everywhere. Put what the design feels like in the text (flat or shadowed, dense or airy, sharp or round) and the tokens and where they came from in the details. Prototypes and other threads read it from there.

When the user names a different look later, pass the new `theme` and update the memory entry.

On the page, use the design through the kit's variables, never raw colours: the page has no background, so a hard-coded colour that reads in light mode disappears in dark mode.

- Colours: `--color-ink` (what matters), `--color-body` (prose), `--color-muted` (support), `--color-hairline`, `--color-hairline-strong` (outlines), `--color-surface` and `--color-surface-card` (fills), `--color-primary` (the one accent), `--color-danger`, and `--series-1` to `--series-6` for charts.
- Type and shape: `--font-sans`, `--font-mono`, `--radius-control`, `--radius-card`. Text is 13px; spacing steps are 4, 8, 12, 16, 24, 32.

## The kit

The page is wrapped in a kit: the variables above, a few classes, and helpers on `window.canvas` that you call from a `<script>` at the end. Use what helps and ignore the rest. It runs sandboxed without network access, so no remote scripts, fonts or images.

- Boxes and arrows: `canvas.diagram("#el", { direction: "lr" | "tb", groups: [{ label, nodes: [ids] }], nodes: [{ id, label, note, path, kind }], edges: [{ from, to, label, dashed, issue }], steps: [{ text, nodes: [ids], edges: [[from, to]] }] })`. It lays the graph out with right-angle arrows that don't cross boxes; don't place boxes and arrows by hand.
  - `kind`: "start", "end", "decision", "io", "store", "new" (proposed), "bad" (a problem). `note` is a few words under the name. `groups` are places (a process, a package, a machine), drawn as a labelled outline.
  - Pointing at a box shows what it connects to. Clicking it shows its note and `path`, which opens the file in the app, and an "Ask about this" button that starts a question about it in the composer.
  - `steps` add numbered stops under the diagram for things that happen in order; each lights up its boxes and arrows with a caption. The whole picture shows until the user presses one. Leave them out when the order is obvious from the arrows.
- Before and after: `canvas.compare("#el", { before: { title, diagram | html }, after: { title, diagram | html } })`; mark changes with kind "new" and "bad".
- Sequences: `canvas.sequence("#el", { actors: ["UI", "Main"], messages: [{ from, to, label, reply, issue }] })`.
- Charts with axes, legend and hover values: `canvas.chart("#el", { type: "line" | "area" | "bar" | "stacked" | "hbar" | "scatter" | "donut", labels: [...], series: [{ name, values: [...] }], xLabel, yLabel, format: "%" | "ms" | fn, height, min, notes: [{ at: label, text }] })`. Scatter values are [x, y]; donut takes one series.
- Any other diagram type: Mermaid in `<pre class="mermaid">…</pre>`, with `canvas.steps("#el", [...])` on its box ids. In Mermaid labels, don't use double quotes or HTML.
- Reaching the app from your own markup: any element with `data-open="path/to/file.ts:12"` opens that file when clicked, and one with `data-ask="About X: "` puts that text in the composer for the user to finish. `canvas.open(path)` and `canvas.ask(text)` do the same from script.
- Classes, if you want them: `h1`, `h2`, `h3`, `p.lead`, `.muted`, `code`, `pre`; `.row`, `.col`, `.grid-2`, `.grid-3`, `.card`; `.badge` (`.new` `.bad` `.warn`); `.finding` (`.ok` `.note`) for a callout; `table`; `.bar` with `<i style="width:40%">`.

## Before the user sees it

The page is drawn out of sight first. If it throws, or has problems the user would see (boxes overlapping, text cut off or hard to read, a diagram shrunk too small, colours that won't survive dark mode), it isn't shown and the result says what to fix: fix it and call `show_page` again. The user only ever sees the version that passed, so there's no need to apologise for earlier tries.
