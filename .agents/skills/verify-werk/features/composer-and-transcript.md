# Composer and transcript

## Sub-features

- Sending a prompt, streamed reply, tool rows ("Worked for Ns", file chips like `hello.txt`).
- ask_user cards: choice, confirm, text; answer or Skip.
- Stop while streaming; Continue after a stop or an error.
- Error card after the provider fails (the app retries first).
- Transcript persists across reload.

## How to get to it (user POV)

Open a project (sidebar button "demo"), click "New thread", type into the composer ("Message"), press Enter. The
reply streams in below. While it runs, the send button becomes "Stop".

## Driving it with werkctl

Send and a tool call (`scripts/write-file.json`):

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/write-file.json --task t
pnpm werkctl click button "New thread" --task t
pnpm werkctl send "write a hello file" --task t
pnpm werkctl wait-settle --timeout 60000 --task t
pnpm werkctl snapshot --root main --task t
```

End state: `DisclosureTriangle "Worked for 1s"`, text "Created", `button "hello.txt"`; the file is in
`$TMPDIR/loop-verify/<hash>/repos/demo/hello.txt`. After `reload` the same lines are there.

Copy a reply and part of it on macOS (`scripts/reply-copy.json`). This replaces the system clipboard.
Start in a new thread. Run `printf 'clipboard check' | pbcopy` before **each** copy and compare immediately
afterward, so stale content cannot mask a failed copy:

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/reply-copy.json --task t
pnpm werkctl send 'Show formatted text' --task t
pnpm werkctl wait-settle --task t
pnpm werkctl snapshot --root main --task t
pnpm werkctl click button 'Copy as Markdown' --task t
pnpm werkctl wait-settle --task t
node -p "require('./.agents/skills/verify-werk/scripts/reply-copy.json').turns[0].say" | cmp - <(pbpaste; echo)
```

Drag from the second `listitem` ref back to the start of “Keep” (`--to 403,206` at the default size; check the
screenshot). Use `press Meta+C` then repeat the drag and `click button 'Copy ⌘C'`. Both must match the middle of
the reply exactly, including the blank lines, link destination, inline code and list markers:

```sh
node -p "require('./.agents/skills/verify-werk/scripts/reply-copy.json').turns[0].say.split('\n\n').slice(1,-1).join('\n\n')" | cmp - <(pbpaste; echo)
```

Then `send 'Check comments'`, wait for settle, and `click button 'Copy as Markdown' --nth 1`. Only the final
`There are **no comments**.` should be copied, not the progress update in the folded work or the first reply.
Send once more for boundary cases: select through the first word and space of the bold phrase (`One **bold** `),
across the hard break (one newline, not two), and from the parent into the nested item (separate lines).
Select from “Inner two” through “Fifth”: the outer list must start at 4, the inner at 2.

Copy a fenced block on macOS (`scripts/markdown-copy.json`). This replaces the system clipboard.
Start in a new thread:

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/markdown-copy.json --task t
pnpm werkctl send 'Show a Markdown block' --task t
pnpm werkctl wait-settle --task t
pnpm werkctl snapshot --root main --task t
printf 'clipboard check' | pbcopy
pnpm werkctl click button Copy --task t
pnpm werkctl wait-settle --task t
printf '# Notes\n\n- Keep **bold** and `code`.' | cmp - <(LC_ALL=en_US.UTF-8 pbpaste)
```

`cmp` exits 0 for an exact match. Check the system clipboard, not `navigator.clipboard.readText()`: Boxy permits
writes but not reads.

A Mermaid block, drawn (`scripts/mermaid.json`). Start in a new thread:

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/mermaid.json --task t
pnpm werkctl send 'Show the flow' --task t
pnpm werkctl wait-for image "Mermaid diagram" --task t
pnpm werkctl click button "Expand diagram" --task t
pnpm werkctl click button "Zoom in" --task t
pnpm werkctl press Escape --task t
pnpm werkctl click button "Show code" --task t
```

End state: the diagram, then a window-sized dialog, then the source. A `.md` file's Document view has the same block
(`.loop-mermaid`): clicking its buttons or the diagram must not put the cursor in the code, and an edit to the code
shows in the diagram and saves with `Meta+S`.

Right-click a link in a reply and copy its address (`scripts/markdown-link.json`). This replaces the system clipboard.
Start in a new thread:

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/markdown-link.json --task t
pnpm werkctl send 'Show a link' --task t
pnpm werkctl wait-settle --task t
printf 'clipboard check' | pbcopy
pnpm werkctl click link "release notes" --right --task t
pnpm werkctl click menuitem "Copy link" --task t
printf 'https://example.com/releases/v2?ref=loop' | cmp - <(pbpaste)
```

End state: the menu shows the URL, `Open in browser`, `Open in split`, `Open in default browser` and `Copy link`,
and no Quote/Comment/Copy pill; then "Copied link" and the URL on the clipboard. (macOS selects a link's text on
right-click; without the link menu the pill's Copy copied that text.) `click link Ana --right` (a mailto link) shows
only `Copy email address`.

Open a web link in Boxy's browser from its menu (same script):

```sh
pnpm werkctl click link "release notes" --right --task t
pnpm werkctl click menuitem "Open in browser" --task t
pnpm werkctl call browserTabs --task t                       # a tab of the thread at the URL
pnpm werkctl click tab Chat --task t
pnpm werkctl click link "release notes" --right --task t
pnpm werkctl hover menuitem "Open in split" --task t          # opens the submenu; a click would close it
pnpm werkctl click menuitem Right --task t
```

End state: `browserTabs` lists a tab per open at `https://example.com/releases/v2?ref=loop`; after Right there are two
`[data-pane]`, the new one holding only the browser tab. The page itself may screenshot as white (no GPU); its tab
title "Example Domain" shows it loaded.

ask_user (`scripts/ask-user.json`):

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/ask-user.json --task t
pnpm werkctl send "pick a database" --task t
pnpm werkctl wait-for heading "Which database?" --task t
pnpm werkctl click button "SQLite Recommended" --task t
pnpm werkctl wait-settle --task t
pnpm werkctl requests --last 1 --task t
```

End state: the card is replaced by "Answered … You answered: SQLite", then the reply "Going with SQLite."; the last
request's tool message is `1. Which database?\n   Answer: SQLite`.

Keep typing when an agent card arrives (`scripts/delayed-proposal.json`). Start with an empty composer in an
existing thread. Run the commands together so the first keys arrive before the card:

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/delayed-proposal.json --task t
pnpm werkctl send "Propose a test bot" --task t
pnpm werkctl press 'a c ArrowLeft' --task t
pnpm werkctl wait-for button 'Make bot' --task t
pnpm werkctl press b --task t
pnpm werkctl eval 'document.activeElement.matches("[data-composer-input]") && document.activeElement.textContent === "abc"' --task t
pnpm werkctl click button Reject --task t
```

End state before Reject: `true`. Use `press`, not `insert` or `type`: inserting text can restore focus and hide a failure.

Stop (`scripts/slow-stream.json`):

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/slow-stream.json --task t
pnpm werkctl send "stream slowly" --task t
pnpm werkctl click button Stop --task t
pnpm werkctl wait-settle --task t
```

End state: partial text of the reply, then "Stopped." and `button "Continue"`.

Error (`scripts/error-500.json`):

```sh
pnpm werkctl model .agents/skills/verify-werk/scripts/error-500.json --task t
pnpm werkctl send "hi" --task t
pnpm werkctl wait-settle --task t
```

End state: an `alert` with "Turn failed", "The provider had an error (500). Try again in a moment." and
`button "Continue"`.

Missing workspace folder in an existing conversation. Seed a test project and complete a scripted turn, then
rename the seeded folder under the harness's `repos/` directory. Wait for the five-second path cache to expire
before reloading the app.

```sh
pnpm werkctl reload --task t
pnpm werkctl snapshot --root main --task t
pnpm werkctl click button "Workspace settings" --task t
pnpm werkctl snapshot --root main --task t
pnpm werkctl click button Cancel --task t
```

The "Folder not found" alert wraps its message beside a "Workspace settings" button in the top-right corner.
The button opens General for the affected workspace, where Folders marks the old path "unavailable".
Cancel returns to the same conversation.

Link hover cards (a Linear issue, GitHub issue or pull request link in a reply shows the item). Register a stand-in
server under the name the app looks for (`linear` answering `get_issue`, `github` answering `issue_read` and
`pull_request_read`) with
`call mcp '{"type":"mcp.save","name":"linear","config":{"command":"<node>","args":["<script>"]}}'` (a stdio
JSON-RPC script), script a reply with a `https://linear.app/<ws>/issue/KEY-1` link, then:

```sh
pnpm werkctl hover link KEY-1 --task t        # the card opens after 400 ms
pnpm werkctl eval 'document.querySelector("[data-slot=preview-card-content]")?.innerText' --task t
pnpm werkctl hover button Overview --task t   # moves away; the card closes
```

End state: the card shows the key, status and title, then the item's details: for a Linear issue its assignee,
priority and team; for a GitHub issue its assignees and who opened it; for a pull request who opened it and the
lines it adds and removes. With no `linear` server, or one that's turned off, waiting for a sign-in or failed, there's
no card and the link is unchanged; a hover never restarts the server.

## Gotchas

- The host keeps a link preview for 5 minutes by item, so a second link to the same item (`/issues/5` after
  `/pull/5`) never reaches the stand-in server. Use a fresh item number for each path you want to see live, or
  relaunch the app, which clears it.
- The app retries provider errors three times; `error-500.json` has four error turns so the card shows. With
  fewer, a retry eats a later turn.
- `send` sends into whatever thread is open. Click "New thread" first for a clean transcript; `Meta+N` did not
  open one in testing.
- The answer card's textbox ("Filter the answers, or type your own") takes focus; Enter picks the highlighted
  (recommended) option.
- Thread titles come from `fake-small`, so every new thread is called "Fake title".
