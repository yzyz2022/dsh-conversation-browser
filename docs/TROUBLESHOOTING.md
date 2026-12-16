# Troubleshooting

Start with `cdp_status`. `ready:true` means this conversation's browser is up
even when `targets` is empty (only the internal marker tab exists).

## The button says Start CDP / cdp_status says no browser

Click the button or call `cdp_start`. Dedicated browsers are created on demand.

If `cdp_start` returns `running:false`, read its `error` field:

- **launcher not found** — `config.launcher`, `DSH_CDP_LAUNCHER`, or the bundled
  `start-cdp.bat` is missing; verify the plugin directory and the path.
- **bundled launcher is Windows-only** — automatic launch only works on Windows.
  On another OS, start Chrome/Edge yourself with a debug port and pass `port`
  explicitly to the CDP tools.
- **no launcher configured** — set `config.launcher` or `DSH_CDP_LAUNCHER`.
- **launcher exited with code N** — inspect `%TEMP%\dsh-cdp-launcher.log` (the
  Host's temp directory, `dsh-cdp-launcher.log`) and make sure Chrome/Edge is
  installed. The launcher may also be failing to bind the chosen port; check
  the "Windows reserved ports" section below.
- **timed out** — the launcher process is still running. Check the launcher log
  and retry after it exits.

## "not this conversation's browser (its dedicated marker tab is missing)"

The recorded port is not answering with this conversation's marker page. This
usually means:

- the conversation's browser was closed and the port was reused by a different
  browser;
- the port file is stale after a profile/manual change;
- a different DSH Host wrote to the same state directory.

Call `cdp_start` (or click the CDP button) to start/refresh this conversation's
browser. Do not point `cdp_*` tools at another conversation's port unless that
is intentional; tab ownership rules still apply.

## The browser starts but no window appears

This is expected. The dedicated browser is started off-screen with the
anti-throttle flags. It never opens the DSH GUI. The composer button is the
status surface; do not look for a visible window.

Do **not** minimize it. Keep it off-screen rather than minimized: minimized
Chrome stops compositing, which makes `Page.captureScreenshot` time out.

## The window title is not the conversation title

The default title comes from the internal marker tab. A fresh launch writes the
conversation title into that tab, and a running browser updates it when DSH
records a `session/title` change. If the window shows a page's title, a normal
page tab is active; switch back to the marker tab. Call `cdp_start` to resync an
already-running browser. A conversation that does not have a title yet keeps
the marker's default `DSH-CDP` title.

## A page is on the DSH login screen

`cdp_open` detects the DSH login page and injects the local browser-session
cookie before trying again. If it still cannot log in:

- The DSH login page message usually says another DSH process or account owns
  that port. Reopen the page through `cdp_open` or check the DSH remote
  connection.
- For a non-DSH site, log in manually in that conversation's browser. Because
  every conversation has its own profile, cookies and logins do not carry over
  between conversations.

## Page timers are slow, or `cdp_eval` sleeps longer than requested

Chrome clamps timers in hidden tabs. The browser launcher passes
`--disable-background-timer-throttling`, `--disable-backgrounding-occluded-windows`,
`--disable-renderer-backgrounding` and
`--disable-features=CalculateNativeWinOcclusion` to remove the clamp.

- `cdp_status` returns `timers` for the first visible page. `clamped:true`
  means that browser was not started with those flags; restart it with
  `cdp_start`/the CDP button.
- Host-side waits (`waitMs` on `cdp_eval`/`cdp_assert`, or a `wait` step in
  `cdp_batch`) are not clamped.
- Inside page JS, `await window.__cdpWait(ms)` uses a worker timer.
- `cdp_eval { unthrottleTimers:true }` patches `setTimeout` for that page's
  lifetime; call `window.__cdpRestoreTimers()` to undo it.

## Windows reserved ports

A port excluded by Windows (for example via
`netsh int ipv4 show excludedportrange protocol=tcp`) cannot be bound. Dedicated
browsers ask the Host for a free port, so they avoid currently excluded ranges
automatically. Legacy fixed-port mode (`7311`) still has to retry other ports;
if it cannot find one, use a browser with an explicit working `port`.

## Legacy shared browser on 7311

Double-clicking `start-cdp.bat` without a dedicated session context keeps the
old behavior: it starts or reuses a shared browser on `127.0.0.1:7311` and opens
the DSH GUI. The conversation tools do not use it by default.

To target it deliberately, pass `port: 7311` to a tool. Without an explicit
port, a tool always uses the calling conversation's own browser. If a tab was
opened by hand or before ownership was recorded, adopt it by `targetId`.

## Plugin seems missing or another Host still uses the old behavior

- Verify `dsh-conversation-browser` is enabled on the Plugins page.
- If you previously installed `dsh-cdp-browser`, disable/remove it; keeping both
  plugins active registers duplicate `cdp_*` tools. Refresh the DSH page after
  replacing the plugin so the old toolbar button unloads.
- Profiles and DSH Hosts have separate installations. A second running Host
  (another port/profile) reloads the plugin on its own; restart it or enable the
  plugin again.
- The plugin requires Node.js 22 or newer. There is no build step, so a failed
  load is a module/path or DSH compatibility problem, not a missing build.

## Browser process cleanup

The plugin does not currently provide a "stop this conversation's browser"
button. Close the browser's window/process to end it; a Host restart alone does
not necessarily close the separate browser process. The next
`cdp_start`/button click creates a fresh browser if the conversation no longer
has a live marker-verified browser.

## Error logs

Failed `cdp_*` calls are saved under the plugin's `cdp-errors/` directory. If a
log is missing, check that the failure was a CDP tool failure (not a UI-only
launcher failure). See [cdp-errors/README.md](../cdp-errors/README.md) for the
format and how to delete old incidents.
