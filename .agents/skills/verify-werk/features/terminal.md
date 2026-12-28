# Terminal tabs and settings

Start the test app with `launch --fresh`. Add a project with `seed project demo`.
Use `snapshot --interactive` to find the terminal button. Check that the terminal
input has focus before you enter a command.

```sh
pnpm werkctl click button '/^Open a terminal/' --task my-change
pnpm werkctl wait-settle --task my-change
pnpm werkctl snapshot --interactive --task my-change
pnpm werkctl insert 'git status -sb' --task my-change
pnpm werkctl press Enter --task my-change
pnpm werkctl screenshot shell --task my-change
pnpm werkctl click button Settings --task my-change
pnpm werkctl click button Terminal --task my-change
pnpm werkctl screenshot automatic --task my-change
pnpm werkctl click combobox 'Terminal theme' --task my-change
pnpm werkctl insert Mocha --task my-change
pnpm werkctl press Enter --task my-change
pnpm werkctl reload --task my-change
```

Check that the selected palette persists after reload. Use Reset in the test profile.
Return to the project and select the terminal tab. Check that the output is still
there and the prompt uses the original colors. Reset also clears shell settings.

To check the Boxy colors, set **Terminal theme** to **Automatic**. Then turn off sync.

```sh
pnpm werkctl click button '/^Sync with terminal /' --task my-change
pnpm werkctl click menuitemradio '/^None /' --task my-change
pnpm werkctl screenshot loop-colors --task my-change
```

Check that you can read the preview and the text in the open tab. The background,
the text, and the prompt must have different colors. Select **Automatic** in
**Sync with terminal** to use the local profile again.

To test a custom Ghostty profile, set `XDG_CONFIG_HOME` to a temporary directory
for launch. Put the test settings in `ghostty/config.ghostty` in that directory.
Use `call terminalAppearance` to check which settings Boxy read. On macOS,
the Ghostty configuration in Application Support can override these values.

To check that a manual choice persists, use a Ghostty profile with `cursor-style = bar`.
Select **Block** in **Cursor style**. Change **Sync with terminal** to **None** and
then back to **Automatic**. Refresh the profile and reload the window. Check that
**Block** is still selected. Use **Reset** and check that the cursor changes to **Bar**.

To check screen reader output, enable **Terminal and code editor support** under
**Settings → Accessibility**. Wait for the prompt. If `insert` has no effect on
the terminal input, use `press 'e c h o Space o k Enter'`. Check that
`snapshot --root main` contains the output on its own line.
