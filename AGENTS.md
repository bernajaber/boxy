# Building in this repository

## Engineering guidance

- **Understand the codebase before acting.** Many architectural decisions in this repo are undocumented. Read and understand the surrounding code holistically, then plan with confidence and evidence before making changes.
- **Solve the root problem, don't patch fix.** Understand the core problem and why it occurs before changing code. Avoid narrow workarounds or overfitting to a single use case.
- **Design for every supported OS and runtime.** Account for macOS, Linux, and Windows, as well as both local and cloud runtimes, before settling on a solution.
- **Follow existing design and UX patterns.** Reuse established components, visual language, and interaction patterns across the app instead of introducing one-off UI.
- **Harden the solution.** Spend time on edge cases, failure modes, and regressions rather than stopping at the first thing that works.
- **Verify end-to-end.** Test the real user journey thoroughly in a live dev Electron app (and use a VM to verify cross-OS behavior when relevant).

## Pull requests

- Follow `.github/pull_request_template.md`.
- Keep the description short, targeted, and easy for a non-technical reader to understand.
- Always include **before and after** evidence: screenshots from a live dev Electron app for UI or user-journey changes, or before/after benchmarks for performance changes.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
