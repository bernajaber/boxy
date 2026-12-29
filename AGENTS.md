# Building in this repository

## Engineering guidance

- **Understand the codebase before acting.** Many architectural decisions in this repo are undocumented. Read and understand the surrounding code holistically, then plan with confidence and evidence before making changes.
- **Solve the root problem, don't patch fix.** Understand the core problem and why it occurs before changing code. Avoid narrow workarounds or overfitting to a single use case. Always make sure you are fixing the problems hollistically.
- **Design for every supported OS and runtime.** Account for macOS, Linux, and Windows, as well as both local and cloud runtimes, before settling on a solution.
- **Follow existing design and UX patterns.** Reuse established components (`apps/desktop/src/renderer/src/components/ui/`), semantic tokens (`apps/desktop/src/renderer/src/styles/themes/`), and rules in `docs/design-system.md` (enforced by `apps/desktop/test/design-tokens.test.ts`) instead of introducing raw colors or one-off UI.
- **Harden the solution.** Spend time on edge cases, failure modes, and regressions rather than stopping at the first thing that works.
- **Verify end-to-end.** Test the real user journey thoroughly in a live dev Electron app (and use a VM to verify cross-OS behavior when relevant).

## Pull requests

- Use the `pull-request` skill (`.agents/skills/pull-request/SKILL.md`) and follow `.github/pull_request_template.md` when opening or updating a PR.
- Write `Problem` and `Solution` in plain English (no walls of file paths, endpoints, or symbol names); put low-level implementation and test-matrix notes inside a collapsed `<details>` block.
- Always include **before and after** evidence: screenshots from a live dev Electron app for UI or user-journey changes, or before/after benchmarks for performance changes.

## Board cards

- **Tests:** run `pnpm test --filter=@n8n-werk/<name>` for each package you touched, then `pnpm typecheck` and `pnpm lint`.
- **Done:** a failing test reproduced the bug first, that test now passes, and visible changes were driven with the `verify-werk` skill.
- **Stop and report** if the bug cannot be reproduced, or if the fix needs files outside the brief.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
