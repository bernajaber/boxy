# Tabs and panes

## Sub-features

- The tab strip over a thread: Chat, then what's open (files, terminals, browser pages, artefacts, commands), then
  the chat's pages (Code Review, Context, New artefact), then `+`.
- A tab's right-click menu: Move tab to split (Right, Left, Down, Up, then "To pane with <its front tab>" for each
  other pane), Pin tab, the file's actions, Close, Close others and Close to the right, Change title (terminals),
  and Tab colour.
- Split panes: Move tab to split, or dragging a tab onto a pane's edge, splits it there; a drop on a pane's middle
  or its strip moves the tab in. While a tab is held, where it would land is tinted.
- Each pane has its own strip and its own tab in front; the pane with the focus marks its front tab with a line on
  top. The lines between panes drag to resize (`separator "Resize panes"`); double-click shares the space evenly.
- The chat moves like any tab, and its pages go where it goes. Closing a pane's last tab closes the pane.
- What's picked after a pane's `+` (a terminal, a browser page, the file explorer, an artefact) opens in that pane;
  a tab that opens meanwhile, like a page the agent opens, goes where it would have.
- A pinned tab sits first in its strip (after the chat) with a pin where its close button was (`button "Unpin
  <title>"`); Close others and Close to the right skip it.
- Panes, pins and colours are kept per thread in `localStorage` (`rokura.panes`, `rokura.tabMarks`) and come back
  after `reload`. A tab that won't come back (a terminal after a relaunch) is dropped from them.
- From the keyboard: Ctrl+Tab and Cmd+1 to 9 go along every pane's strip in turn; Shift+F10 on a focused tab opens
  its menu.
- With two browser pages in view, the agent acts in the one last in front of the pane in focus.
- Back and Forward (Cmd+[ / ] on macOS, Alt+Left / Right off macOS; desktop only) step through the tabs picked, in
  whichever pane: the focus moving between panes adds no step.

## How to get to it (user POV)

Open two things in a thread (click a file link in the chat and pick "Open as artifact"), right-click one of the
tabs and pick Move tab to split, then Right. Or drag the tab to the right edge of the area under the strip.

## Driving it with werkctl

```sh
pnpm werkctl click tab greet.ts --right --task t
pnpm werkctl hover menuitem "Move tab to split" --task t   # opens the submenu
pnpm werkctl click menuitem Right --task t
pnpm werkctl click tab greet.ts --right --task t
pnpm werkctl click menuitem "Pin tab" --task t             # or a swatch: menuitem Blue, menuitem "No colour"
# Where the panes are, in CSS pixels, for a drag's target:
pnpm werkctl eval "JSON.stringify([...document.querySelectorAll('[data-pane]')].map(p => [p.dataset.pane, p.dataset.focused, p.getBoundingClientRect()]))" --task t
pnpm werkctl drag tab notes.md --to 1030,780 --shot held-over-bottom-edge --task t   # a point near a pane's bottom edge
pnpm werkctl drag tab notes.md --to 1030,780 --shot outline --cancel --task t        # the outline only: let go, no drop
pnpm werkctl drag e2237 --to 640,619 --task t                                        # a separator's ref: resizes
```

End state: one `[data-pane]` per pane, each with its `role=tab` elements; `data-focused` on the one with the focus;
`localStorage.getItem('rokura.panes')` holds the tree, each pane's tabs and front, and the sizes.

## Gotchas

- `drag --to` and `click --at` take CSS pixels, not screenshot pixels: read boxes with `eval` or `find`.
- A held tab's screenshot shows where it would land, not the tab under the pointer: the system draws that.
- Tabs keep their names when they move, so `tab "Chat"` finds the chat in whichever pane has it. `button "New
  artefact"` is there once per pane: pick with `--nth` (0-based, in the panes' order).
- Move tab to split opens when the pointer rests on it, and a click on it then closes it again: `hover` it.
- Close is named with its key (⌘W, Ctrl+W, …): `click menuitem "/^Close \S+W$/"`.
- Change title puts a `textbox "Tab name"` in the tab's place with the keyboard in it: `press Meta+A`, `insert`,
  `press Enter`.
- Escape in a file, artefact or browser tab brings the chat to the front, so don't press it to dismiss a menu
  while one of those has the focus.
- Where the keyboard is: `document.activeElement.closest('[data-pane-content]')?.dataset.paneContent` (`chat` or a
  tab's id). Check it before `insert`, or the text lands in a file.
- What's inside a frame (an HTML file's preview, an artefact's page) is in no snapshot: press in it with
  `click --at x,y`, from the frame's box.
- The built-in browser's page is a native view: the screenshot doesn't show it, and `click` never lands in it. It
  is a CDP target of its own on the `debugPort` that `launch` prints.
- A divider takes the keyboard too: focus it with `eval`, then `press Shift+ArrowRight` (a tenth of the space).
- Terminals end when the app does: after a relaunch a pane that only held terminals isn't drawn.
