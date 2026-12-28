<div align="center">
  <img src="docs/assets/readme-icon.svg" alt="Boxy logo" width="96">

  <h1>Boxy</h1>

  <p>An open-source agent workspace for work.</p>
</div>

Boxy is a fork of [n8n Werk](https://github.com/n8n-io/werk), the agent workspace by n8n Labs. It is not made or supported by n8n.

## What is different from n8n Werk

- **Its own data.** Boxy keeps everything in its own `Boxy` folder and `~/.boxy`. It never reads or moves n8n Werk's data, so both apps can be installed side by side.
- **No telemetry.** Usage data, crash reports and feedback are not sent to n8n.
- **Its own updates.** Boxy looks for updates in this repository's releases.

## Features

- **Any model, any provider.** Anthropic (plan or API), OpenAI (plan or API), Gemini, local models or 1000s of providers or models from our catalog.
- **Visual way of building.** Agents render interactive diagrams, architecture maps, and clickable prototypes from your real components right in the thread, so you make product decisions by looking at the work, not reading walls of text.
- **Work with the context.** Drop comments straight into prototypes, diagrams, or files and the agent updates them in place.
- **Code review guide.** Package and review changes as a structured walkthrough instead of raw git hunks, or have an agent check a branch before you commit.
- **Worktree management.** Worktrees are first-class citizens in Boxy. You can create threads and subthreads under each and keep work organized.
- **Autonomous bots.** Bots can run on triggers or routines, communicate with other bots or communicate with your threads.
- **Memory.** Long threads are observed and compressed so agents don't lose the plot, while long-term memory keeps your preferences, project conventions, and searchable past threads across sessions.
- **Connected to your stack.** Plug in MCP servers (Linear, Slack, Notion, Google Workspace, and more), and turn repeatable multi-step workflows into reusable skills.
- **First-class tasks.** Integrate your Linear, Notion, or Todoist tasks, work on them in threads, and build automations.

## Install

There are no releases yet. Run it from source with Node 20 or later and [pnpm](https://pnpm.io):

```sh
pnpm install
pnpm dev
```

## Taking changes from n8n Werk

Merge upstream's `main`, then put the name back where new text says "n8n Werk":

```sh
git pull --no-rebase https://github.com/n8n-io/werk main
node scripts/brand.mjs
```

## License

[Apache 2.0](LICENSE). The original work is copyright n8n GmbH.
