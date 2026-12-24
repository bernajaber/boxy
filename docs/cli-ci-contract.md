# RFC: One unattended n8n Werk turn for CI

The command is `boxy`. Environment variables keep their `WERK_*` names, and legacy `LOOP_*` variables still work.

**Proposal:** extend the shared host’s existing `boxy -p` command. Conveyor can ask a pre-flight question without standing up a server. A longer [cat-bot job](https://github.com/n8n-io/cat-bot/pull/207) can also keep a desktop-importable thread and a cost ledger without a save dialog. No separate runner or HTTP API.

```sh
boxy --ephemeral --cwd ./checkout \
  --model bifrost/vertex/claude-opus-5-5 --effort high --policy read-only \
  --max-steps 30 --output json \
  --export-session run.loopthread --usage-file calls.jsonl < prompt.txt
```

`--ephemeral` implies `--local --one-shot`. Pass a prompt with `-p` or on stdin. The temporary project disables long-term memory. Workspace instructions such as `AGENTS.md` and mid-turn context compaction still apply. It boots a private host without a socket, ignores `WERK_DATA_DIR` and rejects `--data-dir`. Supply model configuration and credentials at invocation; saved connections and settings are not loaded. The host does not create Git snapshot refs or turn history for this disposable project. Session exports still capture the checkout branch and commit. Thread state stays in memory; temporary host files (including blobs) are removed on graceful exit, not guaranteed after a hard kill. Only an exported bundle can be resumed by importing it. This is not a sandbox: workspace edits and requested files survive. Omit `--ephemeral` to keep a resumable thread, settings and credentials.

For code reviews, add `--review-profile` to `--ephemeral --policy read-only`. Other combinations are rejected. It uses the standard system prompt, unattended guidance, and script mode by default; when script mode is off, `read_file` and `search` default to 200 lines per read and 30 search matches (raise `limit` or `max_results` for more, and search reports when it caps context at 20 lines). `run_command` and `search` use n8n Werk’s standard limits: results up to 40,000 characters stay inline, and larger results include a 36,000-character preview and a path to the full result. The profile puts project rules and the tool catalog before run-specific context and omits desktop tools. It does not change the approval policy, model or effort.

Use `--enable-model <provider/model>` once per additional model. Only `--ephemeral` accepts it. `--model` (or `WERK_MODEL`) sets the parent model. Supply both in `provider/model` form. Before the first turn, n8n Werk enables each distinct model in the private host. `spawn_agent` can request any of them by name or ID. Without a request, it still inherits the parent model.

```sh
boxy --ephemeral --model bifrost/anthropic/claude-opus-5-5 \
  --enable-model bifrost/openai/gpt-6.3-astra --base-url "$MODEL_ENDPOINT" \
  --policy read-only --output json < prompt.txt
```

With `--base-url`, all models must have the same provider prefix and share the same connection. The routes after `bifrost/` can differ. Without `--base-url`, n8n Werk uses the normal catalog and environment credentials for each provider. If registration fails, the run exits with `invalid-config` before the first turn.

For pre-flight, choose a fast model, send the evidence on stdin and omit both artifacts if not needed. A sub-five-second response is a target, not a measured guarantee.

`--one-shot` skips the title and final memory observation for the initial turn only. It keeps mid-turn compaction and waits for an in-flight observation on normal completion. [One reported Poke](https://github.com/n8n-io/cat-bot/actions/runs/49414455590) spent $0.51 and ~16 seconds on a final observation with no next turn. Ordinary runs and resumed turns retain the host defaults. `--max-steps` limits parent steps for this turn, not retries or child calls.

With `--local --one-shot`, a newly booted host uses the `on-demand` catalog policy: bundled rates when it has no cache and knows the price, existing caches with normal expiry, and one network lookup only if the requested model is unpriced. These bundled rates can lag models.dev. Attached hosts keep their own catalog policy.

## Run-scoped MCP

`--ephemeral` starts **zero** MCP servers by default. Only `--ephemeral` accepts `--mcp-config <path>` (once, relative to the invoking directory). This trusted JSON file is the whole configuration, not an overlay. No desktop, project, plugin or legacy MCP imports, saved sign-ins, remote MCP skills, live configuration changes or late tools. The private host also omits n8n Werk's settings and thread-management tools. Ordinary desktop and persistent CLI hosts are unchanged.

```sh
# Supply WERK_MCP_ISSUES and the model credential through the runner's environment.
boxy --ephemeral --mcp-config /run/werk/issues.json --policy read-only \
  --model "$WERK_MODEL" --base-url "$MODEL_ENDPOINT" --output json \
  --export-session run.loopthread --usage-file calls.jsonl < prompt.txt
```

```json
{
  "mcpServers": {
    "issues": {
      "url": "https://issues.example.org/mcp",
      "headers": {"Authorization": "Bearer ${WERK_MCP_ISSUES}"},
      "required": true,
      "timeoutMs": 5000,
      "tools": {
        "get_issue": {"access": "read", "required": true},
        "list_comments": {"access": "read"}
      }
    }
  }
}
```

- Render exact **native**, case-sensitive names, not `mcp__issues__get_issue`, aliases or globs. The model calls `call_tool` with namespace `issues` and tool `get_issue`. `access` is mandatory. Trusted reads work unattended under `read-only`. To enable a write, add e.g. `"add_comment": {"access":"write","required":true}` under `tools` **and** pass `--policy yolo`. Other policies omit writes; subagents cannot write. Server annotations never grant access. Scripts use the same tools; raw host calls are disabled.
- Every server specifies `required` and `timeoutMs` (integer 100–60000, total startup budget per server and separately per call). Servers start concurrently before inference. A required server must expose at least one usable grant and **all** tools marked `required: true`. Other tools are allowed, not prerequisites. Optional servers (`required: false`) cannot declare required tools. Unavailable optional servers are omitted with a stderr warning. Invalid configuration or a required failure returns exit 2, `invalid-config`, null IDs and no inference. Readiness checks initialization and tool listing, not whether the upstream will authorize each operation. No sign-in, redirect, retry or reconnect after failure. Shutdown can add SDK cleanup time.
- Use Streamable HTTP (HTTPS, or HTTP on localhost/127.0.0.1/[::1], no URL credentials, query or fragment). Header values are references, optionally prefixed by `Bearer ` or `Basic `. For stdio, **replace** `url` and `headers` with e.g. `"command":"/usr/bin/node", "args":["/opt/issue-server.mjs"], "env":{"TOKEN":"${WERK_MCP_ISSUES}"}`. Use an absolute executable and non-secret literal arguments. No shell interpolation or inherited SDK environment. Omit unused `args`, `env` or `headers`.
- References are `${WERK_MCP_NAME}` with an uppercase letter followed by uppercase letters, digits or underscores. Use single-line credentials of at least eight characters. The CLI consumes the entire `WERK_MCP_` namespace before boot. Only explicit mappings reach each server. Do not also pass those values under other variable names, in argv, prompts, files or URLs. Exact credential values are scrubbed from tool metadata/results and included in the session scrubber. Bundles can contain tool history but no connection configuration or grants. Imports use the receiving host's own settings and credentials.
- Use unique JSON keys, no extra fields. Maximum 256 KiB, 1–32 servers (1–40 letters, digits, `_`, `-`; not `loop`, `browser`, `display`), 1–128 tools each (1–128 letters, digits, `_`, `-`, `.`). Object prototype keys are reserved.

**Trust boundary:** Supply the manifest and executable from outside untrusted checkouts. Trust the renderer, server, transport endpoint and classification: grants cover whole tools, not arguments or downstream side effects. Use least-privilege upstream credentials. This is not an OS sandbox. In particular `yolo` also allows shell commands; same-user process inspection, other files/environment, network, arbitrary server output, encoded secrets and binary artifacts are not isolated by this feature. Use a dedicated worker and restrict OS/network access separately.

## Run-scoped skills

Stage a trusted, pinned bundle outside the checkout, with one `<name>/SKILL.md` directory per skill and its supporting files. Pass Conveyor's `runner.skills` JSON directly, independently of `--mcp-config`:

```sh
boxy --ephemeral --skills-dir "$HARNESS/skills" \
  --skills '[{"name":"triage","required":true},{"name":"review"}]' \
  --output json < prompt.txt
```

- `--skills-dir` resolves from the invoking directory. Omitted or blank `--skills` selects all staged skills; `[]` selects none. Without the directory flag, normal local skill discovery is unchanged.
- With a directory, n8n Werk ignores home skills, keeps built-ins and project skills, and gives selected staged names precedence even after refresh. For repeated names the last entry wins, as in cat-bot. Names must be lowercase letters/digits separated by single hyphens (max 64), matching the folder and any frontmatter name. A description is required. Invalid selections, symlinked skill folders or entry files, and missing selected skills fail before inference (exit 2, `invalid-config`).
- `required: true` instructs the model to call `load_skill` before work, as in cat-bot; it does not guarantee compliance. Other selected skills load on demand. No remote MCP skills or Git downloads. The runner owns pinning, staging and cleanup. Keep files immutable during the run. Selection controls discovery and `load_skill`, not filesystem access by other tools. Loaded content may appear in exports.

## Offline benchmarks

```sh
pnpm bench:cli           # build and run both suites, seven launches per case
pnpm bench:cli 30 micro  # isolated fixtures
pnpm bench:cli 30 cold   # real n8n Werk checkout, read-only
```

Every trial launches a fresh Node process with a new home and a scripted localhost SSE model. **Cold means process and host state, not cold filesystem caches, runner provisioning, checkout or real inference.** The Linux `cli-package` CI job runs the installed tarball on PRs and main. It checks the scripted calls, tool success, final answer and requested session and usage files. Timing is reported in the job summary, not gated.

- **Micro:** compare persistent one-shot, ephemeral, stdio MCP discovery and staged skill startup. Ten sequential one-line reads measure the tool loop separately from startup.
- **Cold:** one temporary local clone of HEAD, prepared outside timing so even older builds cannot write snapshot refs into your checkout. Preflight without artifacts, then a review with `--review-profile`, a required skill, a stdio MCP lookup, a repository read and search, session export and usage ledger.

`request`, `first`, `result` and `exit` are elapsed from launch to the first model request, first answer on stdout, `cli.result` and process close. `step` pools individual intervals from a flushed tool-call response to the next model request, including tool execution and loopback transport. `stream` measures final response flush to first answer, `finalize` first answer to result, and `shutdown` result to close. With seven launches, nearest-rank p95 for launch metrics is the maximum. Use more trials for tail comparisons.

Set `BASELINE` to the absolute path of another compatible `werk.mjs` to alternate both builds for every selected case. `WERK_BENCH_BIN` selects the candidate. Catalog lookups receive a simulated HTTP 503 after 200 ms (`CATALOG_MS=0` for immediate failure).

## Result v1

`--output json` writes one object; `stream-json` ends with `cli.result`. Read `schemaVersion`, `sessionId`, `model`, `status`, final `text`, `usage`, `durationMs` (turn only), `artifacts` and nullable `error`. Ignore extra fields. JSON retains `events`; stdout and host data are **not redacted**.

- **0** completed; **1** failed; **2** invalid configuration or setup (null IDs); **3** step or context limit; **130** cancelled or interrupted. Previously all failures returned 1. Check nonzero, not equality with 1.
- Paths resolve from the invoking directory. After a terminal event, try both files independently even on failure or graceful cancellation. Only successful paths appear in `artifacts.session` and `artifacts.usage`. A write error fails an otherwise successful run. A hard kill cannot guarantee output.
- Session export uses desktop’s secret scrubber and native `.loopthread` format. Review personal data and attachments before sharing. The local CLI writes the file, never a remote caller.
- Usage JSONL is the host’s v1 ledger, one row per recorded provider attempt for this thread through the terminal event, including memory and subagents. `usage` separates uncached input, cache reads/writes and output (including reasoning). `price` lists USD per million tokens and any tiers; `cost.total` is USD, `cost.estimated` flags fallback rates. Null cost means unknown. The result sums known rows in `usage.knownCostUsd`; `usage.costUsd` is null if any cost is unknown. Use `--one-shot` to avoid background work after the result.

**Review:** accept the differentiated exits and failure on requested artifact errors? Keep one-shot opt-in for resumable `-p` threads? An older attached host rejects the new run options; use a matching host or a fresh data folder.
