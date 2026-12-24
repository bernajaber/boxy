# Accessibility

Use the isolated app with a test project. Open **Settings → Accessibility**.
You can also press Meta+K and enter `reduce motion`, `plain`, or `screen reader`
in the **Search commands and workspaces** combobox. Press Enter to open the page.

```sh
pnpm werkctl snapshot --interactive --task my-change
pnpm werkctl click button Settings --task my-change
pnpm werkctl click button Accessibility --task my-change
pnpm werkctl a11y accessibility --check --task my-change
pnpm werkctl click button '/^Reduce motion /' --task my-change
pnpm werkctl click menuitemradio '/^Always /' --task my-change
pnpm werkctl click button '/^Spinner words /' --task my-change
pnpm werkctl click menuitemradio '/^Off /' --task my-change
pnpm werkctl reload --task my-change
pnpm werkctl wait-for button 'Spinner words Off' --task my-change
pnpm werkctl snapshot --interactive --task my-change
```

Check that the selected values persist. **System** shows the current device state.
If the device requests reduced motion, Boxy uses a static label for **Rotating**.
**Plain** shows “Thinking…” and **Off** shows only the icon during normal work.
Warnings and input requests stay visible.

Return to the project. Use the workspace button from the snapshot.
Its name can include the current thread state.

```sh
printf '%s' '{"turns":[{"hang":true}]}' | pnpm werkctl model -
pnpm werkctl send 'Think for a while' --task my-change
pnpm werkctl wait-for button Stop --task my-change
pnpm werkctl screenshot working --task my-change
pnpm werkctl a11y working --check --task my-change
pnpm werkctl snapshot --root main --task my-change
pnpm werkctl click button Stop --task my-change
pnpm werkctl wait-settle --task my-change
pnpm werkctl snapshot --root main --task my-change
```

Check for zero running animations with **Reduce motion** on. Compare screenshots
at least four seconds apart to catch phrase changes. With **Announce progress**
on, the status changes from “Working.” to “Response stopped.” Check terminal
output in the accessibility tree after you turn on **Terminal and code editor support**.

The `a11y` command runs axe in the active window. It saves the report with
the task evidence. Use `--check` to return an error for violations. Review the
incomplete checks separately. An overlay or a transparent background can prevent
axe from measuring contrast. Check focus order, keyboard operation, announcements
and motion in the app.
