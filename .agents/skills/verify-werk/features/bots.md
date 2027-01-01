# Bots

Bots replaced Automations: there is no Automations page, flag or IPC any more.

## Sub-features

- Bots page: Hire box ("Describe a job…" → Set up), the list of bots.
- Bot settings: name, job, "How it acts" (policy, "Also works in" folders), "On its own" (routines), apps and their
  access, bot-only rules, Activity, Earlier runs (for bots moved from automations).
- A bot's conversation: one long thread, header chip "Settings", routines as quiet "Routine · …" lines.
- Migration: at launch, an old `data/automations.json` becomes bots (one per automation, routine on the same
  schedule, folders from its project) and is renamed `automations.moved-<ms>.json`.

## Driving it with werkctl

```sh
pnpm werkctl call saveBot '[null,{...BotInput}]' --task t      # quicker than the form
pnpm werkctl click button "/^Bots/" --task t
```

Handoffs: `scripts/bot-handoff.json` (Mira asks Scout, Scout answers, the answer comes back as a new message).

Stuck handoff: `scripts/bot-stuck.json` with Mira on `auto` and Scout on `ask`. Send Mira "find me flights to Lisbon",
wait ~8s (Scout stops on an approval card), then send "and?". Turn 3's `expect` only matches when Mira's message carries
the open-requests note ("Scout is waiting on the user's go-ahead … touch fares"); check with `requests --last 3`. Mira's
"Asked Scout" row shows "Waiting for you", and only the latest open request to a bot shows a status. After editing
renderer files, `reload` before screenshots: an open window doesn't always pick the change up.

Scout's approval also shows at the foot of Mira's chat, after her latest words, as a small "Scout needs your OK"
card; `click button Allow` there answers it in Scout's
conversation, Scout carries on and its answer comes back to Mira (the script's turn 4 then sees Scout's command output
instead of "and?", so that reply reads as a fake-model mismatch; the round trip is what's checked).

New bots start on the subagent model, which is `fake-small` in the fake profile and ignores scripts: save each bot
again with `"model":"<fake-main id>"` (`defaultModelId` in `data/settings.json`) before loading a script.

Migration: `cleanup --keep-data`, write `data/automations.json` (`{automations:[{id,name,prompt,projectId,policy,
mcpServers:null,schedule,enabled,attachments:[]}],runs:[]}` with a seeded project's id), `launch`, then read
`data/bots.json`. Relaunching must not add bots again.

## Handing work to a thread (task round trip)

`model scripts/bot-task.json`, then `send "can you explore some sidebar designs for me?"` in a bot conversation.
The bot starts "Explore sidebar designs" with no card; a "Messaged" card shows it running. After `wait-settle`
(twice: the answer starts a second bot turn) a "Message from Explore sidebar designs" row and the bot's own
summary follow. `click button "/^Explore sidebar designs/" --nth 1` opens the task thread, on the
main model, not the bot's. It starts with the bot's message: its name, which opens the bot's chat, and a "Bot" badge.

## Whose thread it is

A bot's thread only shows in the workspace's list when the bot starts it with `"for_user": true` (and `"workspace":
"demo"`); without it the thread is private to the bot. In the list it has the bot's face with the thread's dot on it,
or a small spinner while it works (`image "<bot> is working on this"`, `needs your input`, `is stuck`, or
`image "Unread, run by <bot>"`); none once read.

To see it stuck, script three `error` turns after the start and open another chat meanwhile: opening the thread clears
its dot.

## A started thread's approval at the foot of the bot's chat

`model .n8n-loop/verify/bot-thread-approval.json`, bot on `auto` with the fake-main model, then `send "please run the
evals"`. The bot starts "Run evals" in `demo` (werk_threads needs `"project"`), and the thread asks before
`rm -rf tmp-evals` (dangerous commands ask even under `auto`; started threads take the bot's policy). After ~10s a
"Clear old eval results · Run evals needs your OK" card sits under the bot's last bubble; `click button Allow` runs it
in the thread (nested sandbox makes it exit 71, expected), and a "Thread · reported back" card and the bot's summary follow.

## Messages sent while the bot works (quick replies)

`model scripts/bot-burst.json`, then in one shell line: `send "what did I do on friday?"`, `sleep 3`,
`send "and monday?"`, `sleep 2`, screenshot, `sleep 8`, `send "tuesday too"`, `sleep 2`, screenshot, `wait-settle`.
Each message shows at once with a `fake-small` reply echoing it ("On it, adding "and monday?" too."), the status line
becomes "Checking Friday and Monday", then "Checking Friday, Monday and Tuesday", and one answer covering all three
ends the turn. The thread file's later user messages carry "answered at once on your behalf". The bot's settings
show "Answers you in about Ns" above What it did (`call botPace '["<bot id>"]'`).

A message sent mid-turn shows as a bubble (`[data-sent]`) before its quick reply lands, and the bot's queue bar
stays empty. `fake-small` replies too fast to screenshot that; time it with an `eval` that calls `queueMessage` and
watches for `[data-sent]` with a MutationObserver (about 15ms).

## Mod panels in a bot's chat

Write a mod to `data/mods/<id>/` (`mod.json` with `ui.slots`, `host.ts`) that registers one panel with
`surfaces: ['thread', 'bot']` and one without, then `call modsRefresh`. In the bot's chat, `click button "Show right
panel"`: the first sits after Requests and Folders, the second only shows beside regular threads. With its tab in front,
`call modsSetEnabled '[{"id":"<id>","enabled":false}]'` goes back to Requests.

## Gotchas

- Bot rows in the sidebar open settings only on hover; open the conversation, then the header chip "Settings".
- `launch --fresh` can leave bots from an earlier run in bots.json.
