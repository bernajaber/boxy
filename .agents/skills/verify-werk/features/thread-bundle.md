# Open in Boxy: thread import

Use `seed project demo` first. The dev build does not register `loop:` with the OS. In the isolated Electron main
process, stub the DevHub download with raw `.loopthread` bytes (`application/octet-stream`) and emit `open-url`
with a synthetic link like the one in `apps/desktop/test/devhub-import.test.ts`. Never use a real signed link in
commands or evidence. The native file picker is a different entry point.

- Hide the window and emit `second-instance` with just `['Boxy']`: the window shows without an import.
- Expired link: `snapshot` shows the instruction to go back to DevHub. Emit a valid link without reloading.
- For a local error, remove the isolated profile's fake models after preview. Import should suggest Settings, not
  DevHub. Add a fake model and retry in the same dialog without another download.
- `wait-for button Import`, then `snapshot`: check the title and `button "Workspace"` before confirming. When the bundle's repo uniquely matches a local workspace, that workspace is preselected; when there is no unique match (different repo, multiple checkouts, or legacy bundle without a remote), `button Import` stays disabled until you pick a workspace.
- `click button Cancel`, then `call getWorkspace`: no new thread. Open the same link again.
- `click button Import`, `wait-settle`, `reload`: the imported thread and its history persist in the chosen
  workspace, with no new worktree. `requests --last 3` should show no model calls on a fresh run.
