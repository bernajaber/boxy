# Durable threads

A thread keeps going through crashes, restarts, sleep, lost connections and slow models, on any device. No finished step is lost, no message is lost or run twice, and no device overwrites another.

## The idea

**A thread is an append-only log. One owner at a time appends to it. Everyone else leaves messages in its inbox.**

```mermaid
flowchart LR
    P[People, phones, bots] -->|put| I[Inbox]
    I -->|take in| O[Owner: the process running the agent]
    O -->|append each step| L[Log]
    L -->|read| P
```

## What is stored

Three additive Postgres tables (scoped by `account_id` with Row-Level Security, matching every other tenant table):

| Table                | Holds                                                                                               |
| -------------------- | --------------------------------------------------------------------------------------------------- |
| `thread_runs`        | `account_id`, `thread_id`, `owner`, `owner_until`, `state`, `tries`, `place`, `next_seq`, `last_at` |
| `thread_log_entries` | `account_id`, `thread_id`, `seq`, `owner`, `message_id`, `entry`, `created_at`. Append-only         |
| `thread_inbox`       | `account_id`, `thread_id`, `pos`, `message_id`, `message`, `created_at`. FIFO                       |

- `owner`: `<host>/<process>/<run>` — a fresh random run token minted on every `take`, never reused.
- `state`: `idle`, `running`, or `waiting` for an answer from the user.
- `tries`: how many times the thread was taken since a new message arrived or a run cleanly paused/ended.
- `place`: which computer has its files (`host`), or `cloud`. Moving a thread between a laptop and the cloud updates `place` when unowned.

An entry is one of: `seed` (baseline pointer for pre-existing threads), `message`, `reply`, `tool_result`, `question`, `answer`, `stop`, `summary`, `rewind`, `notice`, `end`. Entries taken from the inbox keep their `message_id` (enforced unique per thread via `PRIMARY KEY (account_id, thread_id, message_id)` on `thread_inbox` and a partial unique index on `thread_log_entries (account_id, thread_id, message_id) WHERE message_id IS NOT NULL`).

The conversation is what you get by reading the log in order:

- **Rewinding** appends `rewind(to_seq)` — nothing is deleted, and `seq` never repeats. Readers skip `(to_seq .. rewind_seq]`.
- **Reading fast:** UI pages backward by `(account_id, thread_id, seq DESC)`; the model reads forward from the latest active `summary` (ignoring any inside a rewound range), keeping long threads `O(recent turns)`.
- **Streaming:** Text deltas and live tool output stream ephemerally while a step runs, and the completed step is appended to `thread_log_entries`. Catching up after a disconnect is just `seq > last_seen`.

### Schema (Migration 21 — purely additive)

```sql
create table thread_runs (
  account_id  text   not null default 'local',
  thread_id   text   not null,
  owner       text,
  owner_until bigint not null default 0,
  state       text   not null default 'idle' check (state in ('idle', 'running', 'waiting')),
  tries       int    not null default 0,
  place       text   not null,
  next_seq    bigint not null default 0,
  folded_seq  bigint not null default 0,
  last_at     bigint not null default 0,
  primary key (account_id, thread_id)
);

create index thread_runs_cut_off_idx
  on thread_runs (place, account_id)
  where state = 'running';

create table thread_log_entries (
  account_id text   not null default 'local',
  thread_id  text   not null,
  seq        bigint not null,
  owner      text   not null,
  message_id text,
  entry      json   not null,
  created_at bigint not null,
  primary key (account_id, thread_id, seq)
);

create unique index thread_log_entries_msg_idx
  on thread_log_entries (account_id, thread_id, message_id)
  where message_id is not null;

create table thread_inbox (
  account_id text   not null default 'local',
  thread_id  text   not null,
  pos        bigserial not null,
  message_id text   not null,
  message    json   not null,
  held       boolean not null default false,
  stops      boolean not null default false,
  created_at bigint not null,
  primary key (account_id, thread_id, message_id)
);

create index thread_inbox_waiting_idx
  on thread_inbox (account_id, thread_id, pos);
```

- `folded_seq`: the entries before it are in the older tables too, so opening a thread reads only what is new.
- `held`: a message the user keeps for later; it isn't work until it is sent.
- `stops`: an answer or a stop, which only means something to an open turn or a live background script approval whose host holds the run lease.
- `json`, not `jsonb`: a message is kept exactly as it was sent.

All three tables enable and force the standard `tenant_isolation` RLS policy (`account_id = current_setting('app.account_id', true)`). `thread_runs` and `thread_inbox` also have a read-only `find_work` policy, which the server turns on for one query: the search for cut-off runs across accounts.

Triggers on `thread_logs` and `thread_journal` catch an app from before logs, which saves without asking who runs the thread: it is refused while somebody does, and otherwise what it saved is the conversation from then on.

## Six operations

Each is one Postgres transaction that locks the `thread_runs` row (`FOR UPDATE`) first. Time is always `floor(extract(epoch from clock_timestamp()) * 1000)::bigint` from the database.

| Operation                                  | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `put(thread, message_id, message)`         | Ensures `thread_runs` row exists; inserts into `thread_inbox` and resets `tries = 0` **only if** `message_id` is not already in `thread_inbox` or `thread_log_entries` (duplicates are ignored without resetting `tries`). A `stop` when `state = idle` and inbox is empty is a no-op                                                                                                                                                                                                                                                               |
| `take(thread, place, dead_owner?)`         | Only if `place` matches, `tries < 5`, and (`owner IS NULL`, `owner_until <= now`, or `owner = dead_owner` after local OS proof of death). Mints a new `owner` for 30s, sets `state = running`, increments `tries` by 1, and returns `next_seq` + inbox                                                                                                                                                                                                                                                                                              |
| `renew(owner)`                             | Sets `owner_until = now + 30s`, every 10s. Matches `WHERE owner = $owner` — even if expired, as long as nobody else took over or released. Returns `{ok, hasInbox}` (or `NOT_OWNER`)                                                                                                                                                                                                                                                                                                                                                                |
| `append(owner, seq, entries, transition?)` | Refused with `NOT_OWNER` unless `owner` still owns the thread. Checks `seq = next_seq`; if `seq < next_seq` and `thread_log_entries` at `seq` was already written by the same `owner`, returns OK idempotently. Extends `owner_until = now + 30s`, appends entries, deletes consumed inbox items, updates `last_at`, and optionally finishes (`state = idle, owner = NULL, tries = 0`) or pauses (`state = waiting, owner = NULL, tries = 0`) **atomically — refused (`INBOX_NOT_EMPTY`) if `thread_inbox` still has unread items**                 |
| `release(owner, leftFor)`                  | Clears `owner` (`WHERE owner = $owner`), whatever waits in `thread_inbox`. `goes-on` (an update, or a server being replaced) decrements `tries` by 1, so a clean restart doesn't spend a try. `again` (the turn couldn't start, such as without a key for its model, or a script in it waited for an answer, which going on only asks for again) keeps the try it used, so it is tried a few times and not for ever. `user` (they quit) sets `tries` to the limit: the thread waits for them, and a new message or Continue gives it its tries back |
| `withdraw(message_id, owner?)`             | Takes an unread message out of `thread_inbox`. While a run has the thread only its `owner` can, because the run may already have read it                                                                                                                                                                                                                                                                                                                                                                                                            |

Reading takes no ownership and changes nothing. Background maintenance when `idle` (like saving a `summary`, an explicit `rewind`, or moving `place`) runs as a single atomic `idle` transaction (`WHERE owner IS NULL AND state = 'idle'`) without burning `tries`.

## The state machine

| Current state         | Operation                                 | Next state | `owner`      | `tries`                       |
| --------------------- | ----------------------------------------- | ---------- | ------------ | ----------------------------- |
| `idle`                | `put` (new message)                       | `idle`     | unchanged    | `0`                           |
| `idle` (inbox ≠ ∅)    | `take`                                    | `running`  | new (+30s)   | `1`                           |
| `running` (unowned)   | `take` (requires `tries < 5`)             | `running`  | new (+30s)   | `+1`                          |
| `running`             | `append` (step)                           | `running`  | same (+30s)  | same                          |
| `running`             | `append(..., wait)` (only if inbox = ∅)   | `waiting`  | `NULL`       | `0`                           |
| `waiting`             | `put` (answer, new message, or stop)      | `waiting`  | `NULL`       | `0`                           |
| `waiting` (inbox ≠ ∅) | `take`                                    | `running`  | new (+30s)   | `1`                           |
| `running`             | `append(..., finish)` (only if inbox = ∅) | `idle`     | `NULL`       | `0`                           |
| `running`             | `release(goes-on)`                        | `running`  | `NULL`       | `-1`                          |
| `running`             | `release(again)`                          | `running`  | `NULL`       | same                          |
| `running`             | `release(user)`                           | `running`  | `NULL`       | the limit: waits for the user |
| `running`             | hard crash (`SIGKILL`)                    | `running`  | stale / dead | same                          |

## The loop

```
take the thread
repeat
  drain inbox (messages, answers, stop)  → append
  if stopped                             → append end, finish
  if an approved question is pending     → run that tool, append tool_result
  ask the model                          → append reply
  for each tool call in the reply:
    if it needs user approval/input      → append question (wait + release); stop here
    run the tool                         → append tool_result
until the reply asks for no tools and append(end, finish) succeeds
```

**One rule makes it durable: wait for each `append` before going on.**

- Because `append(..., finish)` and `append(..., wait)` release the thread **in the same transaction** (and return `INBOX_NOT_EMPTY` if `thread_inbox` gained an item), a message can never slip in unseen and a crash can never leave an orphan lock after `end`.
- Everything a person can do to a run — new message, steering, approval/answer, stop — goes through `thread_inbox`, so every action works from any device. The owner is woken immediately via push notification (SSE/NOTIFY) and also checks on each 10s `renew`.
- While any background `run_script` is active (or has an unresolved approval), the originating host keeps the thread pinned in memory and retains the thread's existing run lease (`state = running`) from script start through every late approval until the script finishes and all its approvals resolve — keeping the lease even if a later foreground turn parks (while routing foreground answers/stops back to normal resume and scoping foreground expiry timers to `turnQuestions`), and releasing to `wait` (if a foreground turn is parked) or `finish`/`idle` once all background work ends. Because the lease is never released while a background script runs, competing workers cannot steal the thread before a late card is published, `stops: true` answers from any device enter `thread_inbox` and commit under the owning worker before the command runs, and another worker reading the transcript will not close a live owner's card. Background `approval.request` events carry `background: true` stamped from the active background script at the request boundary (which also attaches `backgroundLaunchSeq`, while the idle non-turn-question fallback sets only `background: true`) so paged transcripts, `rewind`, and recovery recognize them without call-id matching or the launching turn's `tool.started` row; shared folder cards seal their recipients at the answer (so later callers—including spawned child sessions and rebuilt session generations on the same thread—wait for that save before rechecking authorization and fail closed if the save rejects), share open cards only among compatible callers in the same session while callers with different permission choices or from another live session generation wait for the active card to settle (pausing script execution timeout without arming background provenance until admission) and recheck access, evaluate the late boundary at actual admission so late background folder cards (admitted after the launching turn ends) are one-time Allow/Reject while timely foreground and in-turn/across-turn background approvals stay rememberable, scope foreground Stop so it cancels foreground waiters without closing already-open background cards, and record effective `backgroundLaunchSeq` (or `null` when no background waiter remained) on `approval.resolved`. Passive notices (`appendMcpUpdate`), turn settles, and `rewind` all serialize through the thread's single `writeQueue` under the held lease so concurrent approval events publish and persist in sequence order before any release, and `rewind` stops only scripts from discarded turns while keeping earlier turns' background scripts running and holding the lease until they finish. Session, host-authored, and synthetic recovery-display events allocate from the thread's monotonic sequence counter across rebuilds; narrowing local thread network access aborts unsafe active background scripts via their session's `bgSignal` and stops unsafe detached local-sandbox shell jobs in `Jobs`, while keeping jobs within the new limits (and cloud-placement jobs, which do not apply local network mode) running. If the owning host crashes or restarts, lost-job reconciliation runs on pickup and full-load/aged recovery paths, closing dead background scripts and their unresolved approvals (even while a newer foreground turn is open) while preserving legitimate foreground questions, and settles any abandoned closed-turn lease back to `idle`.
- `stop` applies only to work before its inbox position; any message put after it still runs.

## Picking up after a cut-off

There is no separate recovery step or journal to fold. A cut-off run is simply a thread with `state = running` and no live owner. Whoever takes it reads the log and enters the same loop.

A process looks for work in its `place` at startup and every 30 seconds with one query:

```sql
select thread_id, owner, owner_until
from thread_runs
where account_id = $1
  and place = $2
  and tries < 5
  and (owner is null or owner_until <= $now)
  and (
    (state = 'running' and last_at > $now - $max_age)
    or exists (
      select 1 from thread_inbox i
      where i.account_id = thread_runs.account_id
        and i.thread_id = thread_runs.thread_id
        and not i.held
    )
  )
```

In the cloud, one small sweeper runs this across all accounts (seeing only thread and account IDs) and wakes the owning runner. An account that isn't used is closed only once it runs no thread, also none where a script waits for an answer: that question can't be saved, so closing would have the model asked again.

Only the app and the server look for work. A command line on the same data frees the threads of an app that crashed, and leaves going on with them to the app: nobody would see those turns, and they would be cut off again as it closes.

- **Instant local crash recovery (`<50ms`):** Each process binds a local-only Unix socket `<dataDir>/procs/<process>.sock` (Windows: named pipe + local marker; never synced to cloud blobs). When startup sees a thread in its `place` owned by the same `host`, it probes that socket:
  - `connect` succeeds → live sibling process on this computer → do not touch.
  - `ECONNREFUSED` → kernel already closed it on crash/`SIGKILL`/reboot → call `take(thread, place, dead_owner)` immediately instead of waiting 30s.
  - `ENOENT` → different machine or container → respect `owner_until`.

Half a reply on screen when the turn was cut off is dropped, as the model is asked for all of it again. Background commands don't outlive the app: they are shown as ended, and the agent is told. Nor does what its scripts kept in `state`: the agent is told that it is empty before it writes the next one, so it doesn't take a missing value to mean that something wasn't done.

| The log ends with                           | Then                                                                                                                                                      |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A message or tool results                   | Ask the model                                                                                                                                             |
| A reply with unanswered, unasked tool calls | Append `"cut off, may have taken effect, check first"` for each, then ask the model                                                                       |
| A `question` with no `answer` yet           | Stay `waiting` (the tool never ran). If a new user message arrives instead of an answer, close the question as `"not run (superseded)"` and ask the model |
| A `question` followed by `answer(approved)` | Run the tool (it was paused, never cut off) and append `tool_result`                                                                                      |
| An `answer(approved)` with no `tool_result` | It started and was cut off: append `"cut off, may have taken effect, check first"`, then ask model                                                        |
| An `answer(denied)`                         | Append `"denied by user"`, then ask the model                                                                                                             |

- **Bounds:** Auto-pickup stops and shows **Continue** once `tries` reaches `5`, or when `last_at` is older than **1 hour** on desktop (**24 hours** in the cloud). `tries` increments in `take` _before_ reading the log — and progress mid-run does not reset it — so even a thread that crashes the app on load or on a repeated tool call halts after 5 attempts. Clicking **Continue** is a new `put`, which resets `tries` to `0`.

**A question from inside a script or a subagent** is the exception: the half-run script lives in memory and can't be saved. If the process dies there, the script counts as cut off, its question is closed, and the agent asks again.

Scripts are how the agent runs commands and edits files, so that is the usual case for approving those. Tools the model calls itself, such as asking the user or a connected service, wait across a restart.

## The computer and the cloud

A signed-in computer keeps its own threads and works offline; background sync copies whole conversations between it and the account's cloud storage. So there are two stores, and **one owner at a time holds within each**: among the processes on a computer, and among the cloud's servers, the web and the phone.

- **What syncs is a finished turn.** Steps, questions and the inbox stay in the store where the turn runs. An answer, a message or a stop reaches a running turn from anywhere that uses the same store, so not from the phone to a turn on the computer.
- **A copy only lands between turns.** Storage refuses it, in the same transaction that saves it, while a turn is running, waiting or cut off there. The copy isn't lost: a download is fetched again after the turn, and an upload is kept, also across a restart, until the cloud says its turn ended.
- **Both sides worked on the thread:** when the other side has turns the copy never saw, both are kept, and the cloud's becomes a thread of its own marked as a conflict. The computer remembers, across restarts, what of each thread was last the same on both sides with this sign-in: its number of events, a hash of its turns and its version on each side. That tells the side that changed from the one that didn't, also when a message was edited and the thread is as long as before. Where it remembers nothing, after an update or a new sign-in, it asks the cloud for the same facts and compares them, rather than taking threads of the same length for equal. When the cloud goes on from a copy already kept, that copy grows instead of another being made.

## Losing the thread vs losing the connection

Storage RPC errors serialize `NOT_OWNER` and `INBOX_NOT_EMPTY` as typed error codes (matching `REV_CONFLICT`), cleanly separated from transient 5xx/network failures:

- **Lost the thread (`NOT_OWNER`):** A process is paused, such as by sleep, and another one on the same store takes over (even if it already finished and released). When the first one wakes — or the moment an SSE change event arrives for a thread it is running — its `renew` or `append` gets `NOT_OWNER`. It cancels immediately, suppresses all local events/saves/memory callbacks, drops its in-memory copy, and reloads from `thread_log_entries`. If nobody took over while it slept, `renew` succeeds and it carries on seamlessly.
- **Lost the connection (5xx / timeout):** `append(owner, seq, entries)` is idempotent on `(owner, seq)`, so it retries with backoff for up to 30 seconds without aborting the turn. If the network stays dead past 30 seconds, the run stops locally before its next step and waits to be picked up once reachable.

## Waiting for a model

- **240 seconds** of silence, before or during a reply, ends a try (stays under Node's 300s headers/body timeouts). Local queue wait (such as Claude CLI's concurrency slot) does not count, and `claude-cli`'s internal `startTimeoutMs` matches 240s.
- **Independent retry budgets** (within 3 tries total, jittered backoff ±25%, honoring short `Retry-After`):
  - Quick failures (`429`, quick `5xx`, dropped connections): up to 2 retries.
  - Silence, mid-stream stall, provider timeouts (`408`, `504`, `522`, `524`), or slow overload (`503`, `529`): 1 retry, not burned by an earlier quick 503.
  - Never retry after a user `stop`, quit, or `NOT_OWNER`.
- If it still fails, the run ends with an error that names the model and how long it waited, and long waits emit periodic progress status so the UI never looks frozen.

## Zero-breakage upgrade for existing installs

Existing desktop installs, Cloud SQL accounts, FTS/memory views, sync, and rolling deploys keep working without downtime or destructive migrations:

- **Purely additive Migration 21:** Existing tables (`thread_logs`, `thread_messages`, `thread_events`, `thread_journal`, `thread_leases`) keep their columns and data, so upgrades and Cloud Run rollbacks never break existing schemas or data.
- **Desktop local storage:** the desktop app keeps its data in files, where one process holds the data folder; embedded Postgres is an option. The same rules (`run-rules.ts`) decide for both.
- **Lazy per-thread cutover (no startup migration stall):** Existing threads are **not** bulk-rewritten at boot. They stay readable as-is; the first `put` or `take` on a legacy thread folds any leftover `thread_journal` once and seeds its `thread_runs` row with a `seed` entry (`next_seq = last_seq + 1`).
- **Keep existing read/search features working during transition:** On `append(..., finish)` (and `summary`/`rewind`), project the newly appended messages/events into `thread_messages`, `thread_events`, and `thread_logs` inside the same transaction. That keeps `memory_api` Postgres FTS (`search_tsv`, `turn_num`, `occurred_at`), `readTurnWindow`, `listTurnSummaries`, `manifestSummary()` cloud sync, and thread bundle export/import working with **zero** breakage until legacy tables are retired in a later cleanup.
- **Rolling deploy version skew (`RemoteStorage` HTTP RPC):**
  - New RPC names (`durable.put`, `durable.take`, `durable.renew`, `durable.append`, `durable.release`, `durable.read`, `durable.idleAppend`, `durable.work`): a new desktop hitting an older server detects `Unknown storage RPC operation` and falls back cleanly.
  - A new server refuses legacy `threadLog.write*` / `threadLog.appendJournal` / `threadLog.clearJournal` RPCs from old desktop clients whenever a `thread_runs` owner is live, preventing old clients from clobbering active durable runs.

- **Update the server before the app.** It puts a turn an older app left cut off into the conversation before that syncs; an older server doesn't.
- **The update that installs this version:** the app before it told the user their agents go on, and left a note of which. That note is read once.
- **An older app that syncs with the cloud** sends a thread again as soon as it is refused. While a turn is open in the cloud, the server takes 15 seconds to answer it.
- **Apps and servers from before host API 3** (when projects became workspaces) don't work with newer ones: each refuses the other until both are updated. What an app did meanwhile stays on the computer and syncs afterwards.
- **An older app on the same data:** it reads everything that finished. A turn cut off in this app is unknown to it; if the user goes on with that thread there, what it saves becomes the conversation and the open turn's steps are set aside, not mixed in.

## Implementation order

1. **Model retries & `claude-cli` alignment** (`packages/core/src/control/loop/model-retry.ts`, `model-step.ts`, `errors.ts`, `claude-cli.ts`): independent quick vs silence/stall retry budgets, ±25% jitter, slow 503/529, 240s `startTimeoutMs`, queue-wait exclusion, `modelId` on all timeout/stall errors.
2. **Migration 21 + `DurableThreadStore`** (`packages/host/src/data/pg/migrations.ts`, `pg-durable-threads.ts`, `memory-durable-threads.ts`, `remote-storage.ts`): the 3 RLS tables, the 5 atomic SQL transactions + `read`/`idleAppend`/`work`, typed `NOT_OWNER`/`INBOX_NOT_EMPTY` RPC errors, and the kill-at-every-`append` test suite.
3. **Runner loop, projection, local socket, & sweeper** (`packages/host/src/threads/thread-registry.ts`, `packages/core/src/control/loop/session.ts`, `packages/host/src/app-context.ts`, `boot.ts`): drive turns through `inbox` + `log` + atomic `append(..., finish|wait)`, project to `thread_messages`/`thread_events` on commit, add `<dataDir>/procs/<process>.sock` + startup/30s sweeper, SSE instant fencing, and remove duplicate lease code from `app-context.ts` and `thread-handlers.ts`.
4. **Cloud sweeper & later cleanup** (`apps/server`): cross-account cloud sweeper; once all desktop clients have upgraded, move `memory_api` FTS onto `thread_log_entries` and retire `thread_journal` / `thread_leases`.

## What it can't promise

- **That a tool ran exactly once.** A command cut off mid-flight may have taken effect. Werk never repeats an interrupted tool blindly; it tells the model to check state first.
- **That a run stops the instant it loses the thread.** A tool already running may finish locally; its result is refused by storage.
- **The reply being streamed at the moment of a crash.** It is asked for again.
- **Merging what the computer and the cloud each did to one thread at the same time.** Both are kept, as two threads.

## Why this shape

| Choice                                  | Why                                                                                                                                                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The database refuses old owners         | A paused process can't know it was paused, so checking first isn't enough ([Kleppmann](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)) |
| Fresh `owner` per `take`                | Makes delayed writes or releases from an earlier run mathematically unable to touch a later run                                                                     |
| One append-only log                     | Saving a step is one small insert. Nothing to fold after a crash, nothing to overwrite, and `seq > cursor` gives free sync                                          |
| Atomic `append(..., finish \| wait)`    | Eliminates the crash window between ending/pausing a run and releasing the thread, and prevents unseen inbox races                                                  |
| Saved results, never re-run steps       | A model gives a different answer each time, so replaying code can't rebuild a run                                                                                   |
| One inbox for everything                | Steering, approvals, answers, stop and new messages need the same promise: kept, ordered, and used once from any device                                             |
| Local OS socket alongside DB lease      | Gives `<50ms` recovery after a local crash without giving up multi-device / Cloud Run safety                                                                        |
| One set of rules for every storage type | Files and Postgres apply the same pure functions, so there is one copy to get right, and additive tables keep existing installs and FTS views working untouched     |

## Compared with the others

From reading their source on 2026-12-24.

|                 | One writer                                | Continues by itself                        | Across devices             |
| --------------- | ----------------------------------------- | ------------------------------------------ | -------------------------- |
| Codex           | File lock                                 | Yes, in its background server              | One computer               |
| OpenCode        | Claim saved at start                      | Yes, up to 10 tries                        | One server                 |
| T3 Code         | Named owner on queued work                | Yes, by a setting                          | One server                 |
| Pi (Durable)    | One process per session                   | Yes, stops after 5 without progress        | One process                |
| **This design** | **Per-run token checked on every append** | **Yes, stops after 5 cut-offs in one run** | **Any process on a store** |

## How we know it works

One test does most of the job: **run an agent against a fake model, kill the process at every single `append` (before and after commit), restart, and compare the log with an unbroken run.** Every finished step is there once, every message is there once, and no tool ran twice.

Then:

1. Two live processes on one thread (same or different `host`): only one runs.
2. Hard-kill (`SIGKILL`) on the same computer and restart immediately: picked up in `<1s` via local OS socket proof.
3. An owner that lost the thread gets `NOT_OWNER` and can't append anything, even after the new owner finished and released; zero leaked local events or side effects.
4. A laptop that sleeps past 30s with no contender wakes, renews, and finishes cleanly.
5. The same `message_id` put twice, or the same `(owner, seq)` appended twice after a dropped response, appears once — and a duplicate `put` does not reset `tries`.
6. A message put at the exact instant an owner calls `append(..., finish)` gets `INBOX_NOT_EMPTY`, refuses the release, and runs the message immediately.
7. A `question` paused as `waiting` survives a restart, runs the tool once `answer(approved)` arrives from any device, never says `"may have taken effect"`, and closes cleanly as `"not run"` if superseded by a new message.
8. A late `stop` arriving after `end` is a no-op and never kills the next user message.
9. A thread that crashes every time (on load, mid-model, or mid-tool) stops after 5 tries, even when the model replies in between; a restart gives back its try, unless a script waited for an answer.
10. After the user quits in the middle of a turn, the turn waits for them with a Continue button, however often the app starts. After an update restart or a crash it goes on by itself.
11. A transport failure on `append` for 10s succeeds without ending the run; for 40s stops cleanly before the next step.
12. A quick `503` followed by a 240s silence still gets its silence retry; `claude-cli` honors 240s and excludes local queue wait.
13. Existing legacy threads (with and without leftover `thread_journal`) upgrade lazily on first `put`/`take`, stay searchable in `memory_api` FTS, and reject legacy writes from old clients while a durable run is active.

All on embedded Postgres, real Postgres, and over RemoteStorage HTTP RPC.

### What stops it from breaking later

All of these run in CI on every change. Take any one rule out, such as checking who owns the thread on a save, and at least one of them fails.

| Guards                                                          | Test                                                                          | Run it                                              |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------- | --------------------------------------------------- |
| The design: every order of crashes, sleeps and repeats          | [`DurableThreads.tla`](durable-threads/DurableThreads.tla)                    | `node scripts/check-durable-threads.mjs`            |
| The rules that ship, in every order                             | `packages/host/test/run-rules-exhaustive.test.ts`                             | `pnpm --filter @n8n-werk/host test`                 |
| Every storage type giving the same answers                      | `packages/host/test/thread-runs.test.ts`                                      | the same, with `LOOP_TEST_PG_URL` for real Postgres |
| The computer and the cloud each running turns on one thread     | `packages/host/test/sync-turns.test.ts`, `apps/server/test/devices.test.ts`   | the same                                            |
| No step lost or run twice, killed at every save                 | `packages/host/test/crash.test.ts`                                            | the same                                            |
| Questions, steering, stops and takeovers between devices        | `packages/host/test/durable-runs.test.ts`, `apps/server/test/devices.test.ts` | the same, and `pnpm --filter @n8n-werk/server test` |
| Existing installs: apps from before logs and this one, in turns | `apps/server/compat/older-app.test.ts`                                        | `pnpm --filter @n8n-werk/server test:older-app`     |
| The real desktop app, force-quit in the middle of its work      | `apps/desktop/e2e/force-quit.e2e.ts`                                          | `pnpm --filter @n8n-werk/desktop test:e2e`          |

The Postgres tests run as a user that isn't a superuser, so a query that reaches into another account fails there too.

In production, measure: runs cut off, picked up, and given up on (`tries = 5` / stale), `NOT_OWNER` fences, model retries by reason, and `append` p95/p99 latency.

## Later: several people in one thread

It fits as it is. The owner is a process run token, not a person; anyone can read without touching storage; and everyone writes through the inbox. What it needs is an author on each message and rules for who may do what.
