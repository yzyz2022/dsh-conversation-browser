# Usage and reference

This is the detailed reference for **DSH Conversation Browser**. For installation, the
feature overview and links to the other guides, see the
[main README](../README.md). For output-size and round-trip trade-offs, see
[Token efficiency and CLI](TOKEN_EFFICIENCY.md).

## Per-conversation browsers (default)

Each DSH conversation (Session) gets its own Chrome/Edge browser on demand.
Click the CDP button in that conversation's composer, or call `cdp_start`. The
launcher starts Chrome off-screen with its own profile and a fresh debug port,
and opens a small internal marker tab. It does not reuse an existing browser
and does not open the DSH GUI.

- Profiles live under `%LOCALAPPDATA%\dsh-cdp-browser\profiles\<session-hash>`
  (override the state root with `DSH_CDP_STATE_DIR`). The state root keeps its
  original name so existing profiles survive the project rename. Each
  conversation has its own cookies, localStorage, logins and window.
- The Host asks the OS for a free loopback port for each launch. The port is
  recorded in that profile's `cdp-port.txt` and verified against the marker tab,
  so a stale port that now belongs to another browser is rejected.
- `cdp_*` tools use the calling conversation's port and verify the marker before
  connecting. If that browser is not running they return a `cdp_start` hint; the
  composer button performs the same start action.
- The internal marker tab is hidden from `cdp_status`, target selection and
  `cdp_close`.
- The internal marker tab's document title is the conversation title, so the
  default browser window title matches the conversation. It is updated when
  the conversation is renamed or its generated title changes. If a normal page
  tab becomes active, Chrome's window title follows that page as usual.
- A subagent Session resolves to the top-level conversation it belongs to, so
  delegated agents share their parent chat's browser. Side conversations, forks
  and rewinds are separate Sessions and get their own browser.
- The button is the only status surface. There is no startup popup.

### Launcher details (dedicated and legacy)

`start-cdp.bat` is the only process the plugin spawns. The button and
`cdp_start` run it in dedicated mode (`DSH_CDP_DEDICATED=1` plus a per-session
`DSH_CDP_PROFILE` and `DSH_CDP_PORT`). Dedicated mode skips existing browsers,
starts Chrome off-screen, opens the marker page, writes `cdp-port.txt`, and
exits without opening the DSH GUI.

Both modes pass `--disable-background-timer-throttling --disable-backgrounding-occluded-windows --disable-renderer-backgrounding --disable-features=CalculateNativeWinOcclusion`. An off-screen window — and
every tab that is not the active one — counts as hidden, and without these flags
Chrome clamps page timers to ~1 s, then to ~1/min after a few minutes, which
makes agent waits crawl.

**Legacy shared browser (manual).** Double-clicking `start-cdp.bat` still starts
(or reuses) Chrome with CDP on `127.0.0.1:7311`, opens the authenticated DSH GUI
and parks the window off-screen. `start-cdp.bat --activate` brings that window
back. This mode uses `%LOCALAPPDATA%\dsh-cdp-chrome` and is not used by the
conversation tools by default; pass `port: 7311` explicitly to point a tool at
it. Login in this mode is verified, not assumed: the launcher mints the
browser-session cookie from the `client-connection/browser-session` record in
`$DSH_HOME/.credentials.yaml`, checks it against the DSH port (`DSH_WEB_URL`
when supplied), and only then opens the GUI. When no port accepts the cookie,
use a login link from DSH **Settings → Remote connection**. `cdp_open` can also
heal a 401 DSH tab by injecting the same cookie.

The legacy launcher restarts a running browser that lacks the anti-throttle
flags (`DSH_CDP_NO_RESTART=1` keeps it). If a Chrome/Edge window was started
without `--remote-debugging-port`, it cannot be driven; close it or use a
separate `--user-data-dir`. Node.js is required. Any browser started with
`--remote-debugging-port=<n> --remote-allow-origins=* --user-data-dir=<dir>` can
also be reached by passing `port: <n>` explicitly.

### Web UI: per-conversation status button

The Web client adds one session-scoped button in
`conversation.input.right`:

- `检测中…` while checking, `启动 CDP` when the conversation has no browser
  (red), `启动中…` while it starts (amber), and `CDP 已开` with a green dot when
  this conversation's browser is running. The tooltip includes the debug port.
- Clicking when down starts this conversation's own browser; clicking when
  running re-checks it. There is no startup notice or other popup.
- The button polls every 15 seconds while the page is visible and refreshes when
  the page becomes visible. The page itself performs no CDP connection.
- The button and `cdp_start` both use the authenticated route
  `POST /api/cdp-browser` with `{action:"status"|"start", sessionId}`. A request
  without `sessionId` retains the legacy shared-browser behavior for manual
  callers.

## Tabs within a conversation browser

Every conversation already has its own browser by default, so cookies,
localStorage, logins, downloads and the window focus are isolated between
conversations. Inside one browser, tabs are also scoped to the conversation
(Session) that opened or explicitly adopted them:

- `cdp_open` (and a url-based `cdp_eval` / `cdp_batch` / `cdp_shot` /
  `cdp_assert`) reuses only a tab owned by this conversation. If none matches,
  a new tab is opened.
- Omitting both `targetId` and `url` uses this conversation's most recently
  used own tab, not the first page. A conversation with only the internal marker
  page gets a clear error; call `cdp_open` first.
- `cdp_status` lists this conversation's tabs and unowned tabs. Other
  conversations' tabs (when a tool is explicitly pointed at their port) are
  hidden and counted in `hiddenForeign`; `visible` is the number listed and
  `count` is the total number of CDP records. `allSessions:true` lists them.
- `cdp_close { url }` closes only this conversation's matching tabs.
  `targetId` can close an unowned tab; another conversation's tab requires
  `allSessions:true`.
- Passing another conversation's `targetId` is rejected unless
  `allSessions:true`. Borrowing a tab this way does not transfer ownership.
- Mouse input (`click`, `hover`, `clickAt`) is serialized per browser port
  across processes while it activates a tab and dispatches input. Long-running
  operations on one target (`cdp_eval`, `cdp_batch`, screenshots, assertions)
  are queued inside a Host instead of interleaving their CDP commands.

Ownership state is kept per browser port under
`%LOCALAPPDATA%\dsh-cdp-browser\owners\<host>-<port>.json`. It survives a Host
reload, so a conversation reopened against the same browser remembers its tabs.
An explicit `port` argument bypasses the conversation's own browser; that is an
advanced/manual override, and the tab scoping above still applies to the target
browser.

## CDP error logs (for AI analysis)

Every failed `cdp_*` call is appended to a JSON incident file under the plugin
folder's `cdp-errors/` directory. No error means no file. The same directory's
[README](../cdp-errors/README.md) explains the fields in Chinese.

- **24-hour incidents:** the first error creates
  `cdp-errors/incident-<UTC timestamp>.json`. Errors that arrive within 24
  hours of that incident's `startedAt` are appended to the same file. The next
  error after `expiresAt` starts a new file. Old files are not deleted
  automatically.
- **Tool call record:** `tool` stores the tool name, call id, turn/step and
  arguments; `result` stores the raw tool output and structured value;
  `error` stores the thrown error's name/code/reason. `session` and
  `userRequest` provide the conversation and the latest real user request.
- **Before/after thoughts:** `thoughtBefore` is the assistant step that issued
  the failing call (its `reasoning`, visible `text`, and tool calls).
  `thoughtAfter` is the first assistant message after the error in the same
  turn. It is filled in when that message arrives; if the turn ends first it
  becomes `{status:"unavailable", reason:...}`.
- **What counts as failure:** thrown tool errors, plus ordinary failure
  results from `cdp_batch` (`ok:false`), `cdp_start` (`running:false`) and
  `cdp_close` (a non-empty `failed` list). Normal `cdp_assert` / batch `assert`
  check failures are test results, not tool errors, and are not logged.
- **Size and privacy:** each field is clipped at 40000 characters with a visible
  truncation marker. Files contain call arguments, error text, the user request
  and model reasoning; review them before sharing.
- **Where:** the default is the installed plugin's `cdp-errors/` directory (for
  a local install, the plugin source directory). Set `DSH_CDP_ERROR_DIR` to
  write somewhere else. The active incident is chosen by its `startedAt`
  timestamp, so it survives Host reloads. A small lock file prevents two Hosts
  sharing the plugin from overwriting each other.

The log records the durable session events only; it never changes a tool result
or adds prompt text. Pending after-thoughts captured in memory can be lost if
the Host exits between the error and the next assistant message.

## Tools

| Tool           | Purpose                                                                                                                                                                                                                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `cdp_status` | Start here: list this conversation's and unowned pages + browser version, return target ids;`ready:true` means its browser is running even if only the internal marker page exists; hides other conversations' tabs unless `allSessions`; `duplicates` flags visible tabs that share a url, `timers` says whether a visible tab's timers are clamped |
| `cdp_open`   | Open/reuse a conversation-owned tab for a URL, return its target id; logs a dsh web login page in (`auth`); `reload: true` reloads the matching own tab, or opens the URL if none matches (`opened:true, reloaded:false`)                                                                                                                              |
| `cdp_batch`  | Run many ordered steps in one call on one tab: eval/script, click, fill, type, press, hover, clickAt, goto, reload, wait, waitFor, read, snapshot, assert, shot                                                                                                                                                                                              |
| `cdp_eval`   | Evaluate JS with console semantics (top-level await, last-expression value, persistent const/let); pass`file` + `args` for a saved async script; `maxChars`, `waitMs`, `unthrottleTimers`                                                                                                                                                          |
| `cdp_shot`   | Save a viewport or full-page PNG, return`{path,width,height,bytes}`                                                                                                                                                                                                                                                                                        |
| `cdp_assert` | Run pixel/CSS/DOM/JS checks with optional clicks, return pass/fail                                                                                                                                                                                                                                                                                           |
| `cdp_close`  | Close this conversation's tabs by`targetId` or by `url` substring (`keep` / `dryRun`); `allSessions` opts into other conversations' tabs                                                                                                                                                                                                           |
| `cdp_start`  | Start this conversation's own CDP browser through`start-cdp.bat` (own profile/port, no DSH GUI), then wait (bounded) for the marker-verified port; the user can do the same from the composer toolbar button                                                                                                                                               |

`cdp_batch`, `cdp_eval`, `cdp_shot`, and `cdp_assert` take `targetId` (from
`cdp_status`) or `url`; omitting both uses this conversation's most recently
used own tab. `allSessions:true` expands target selection to tabs owned by
other conversations in the same browser. `cdp_status.ready` is true whenever
the conversation's browser is running, even if it has no visible page yet.
`cdp_assert` caps each check's actual/expected at 240
characters; `cdp_eval` and `cdp_batch` keep results within `maxChars` and write
the full value to a temp file.

## Token-saving workflow: `cdp_batch` and saved scripts

A separate tool call for every read/click/assert re-sends its arguments and
result in the conversation each time. `cdp_batch` runs an ordered list of steps
on one tab through one CDP connection:

```json
{
  "targetId": "...",
  "steps": [
    { "op": "fill", "selector": "#email", "value": "a@b.test" },
    { "op": "click", "selector": "#save" },
    { "op": "waitFor", "text": "Saved", "timeoutMs": 5000 },
    { "op": "eval", "expression": "({ title: document.title, errors: document.querySelectorAll('.error').length })" },
    { "op": "read" },
    { "op": "shot", "savePath": "D:\\shots\\after.png" },
    { "op": "assert", "checks": [ { "name": "saved", "type": "dom", "selector": ".toast", "text": "Saved" } ] }
  ]
}
```

- Result: `{ok:true, results:[...]}` in step order. A failed step stops the run
  and returns `{ok:false, failedAt, error, results:<earlier>}`; this is a normal
  result rather than a thrown tool error, so earlier steps stay visible. Use
  `stopOnError:false` to continue.
- Ops: `eval` (`expression`, or `file` + `args`), `click`, `fill`, `type`,
  `press`, `hover`, `clickAt`, `goto`, `reload`, `wait`, `waitFor`, `read`
  (page text as markdown; `selector` scopes it), `snapshot` (compact
  accessibility outline), `assert` (same checks as `cdp_assert`), `shot`.
  `waitMs` after any step sleeps host-side; `maxChars` clips that step's value.
- Values over `maxChars` (default 8000) return a preview with `truncated` and
  `full` (a temp file with the whole value). Read `full` for the rest rather
  than replaying a step that may have side effects; `maxChars: 0` disables
  clipping on a fresh call.
- `click`/`clickAt`/`hover` first bring a hidden/background target tab to the
  front (Chrome drops mouse input for hidden tabs; the result then includes
  `activatedTab:true`), then dispatch real mouse input at the element centre and
  refuse a covered target, naming the covering element. `type`/`press` do not
  switch tabs and go to the currently focused element; pass `selector` to focus
  a top-level element first when focus may be inside an iframe. `fill` sets the
  native value and fires `input`/`change`; `type` inserts at the caret; `press`
  accepts `Enter`, `Tab`, `Escape`, arrow keys, `Control+A`, `Shift+Tab`,
  letters and digits.
- `read` uses a simplified main-article extractor (title, headings, links,
  lists, code blocks, tables), not a full Readability implementation.
- `snapshot` is the compact accessibility outline (`[role] "name" #id`),
  flattened and bounded by `maxChars`.

For JS worth running more than once, save it to a `.js` file and pass it as
`cdp_eval { file, args }` (or an `eval` step with `file`). It runs as the body
of an async function; top-level `await` and `return` are allowed, and `ctx`
provides the CLI-style helpers:

```js
await ctx.fill('#email', ctx.args.email);
await ctx.click('#save');
await ctx.waitForText('Saved', 5000);
return document.querySelector('.toast').textContent;
```

`ctx = { args, wait(ms), waitForSelector(selector, timeoutMs), waitForText(text, timeoutMs), click(selector), fill(selector, value) }`.

These batch/script/read/snapshot/click/fill helpers mirror the token-saving
parts of `chrome-devtools-cli`; no external binary is required.

The plugin also contributes a short `CDP browser tools` section to the Harness
system prompt through the `systemPrompt` service. That usage guidance therefore
travels with the plugin and disappears when it is disabled, rather than living
in a profile-wide prompt.

### Console semantics and the two old async failures

`cdp_eval` evaluates through Chrome's console mode:

- top-level `await` and multiple statements work; the last expression is the
  value, and top-level `let`/`const` persist in the page's console scope;
- a syntax/runtime error reports the real `SyntaxError`/`Error` text and stack
  instead of just `Uncaught`;
- a returned promise is kept in a page-level Map until it settles and polled
  from the host, instead of being awaited by `Runtime.evaluate`. That removes
  Chrome's `Promise was collected` failure on long dynamic `import(...)` chains
  without re-running the expression. If the page navigates while it is pending,
  the call fails with a clear "promise result was lost" error.

The dev-loop helpers are part of the tools: `cdp_close` collapses duplicate tabs and
`cdp_open {reload:true}` refreshes one in place (or opens the URL when it is not
already open), so a test round needs no script call.
`node cdp-tabs.mjs` is the same code as a CLI for your own shell.

## `cdp_assert` checks

```js
checks: [
  { name: 'bg',     type: 'pixel', x: 0.5, y: 0.9, color: '#245edb', tolerance: 16 },
  { name: 'title',  type: 'css',   selector: 'h1', property: 'color', equals: 'rgb(255, 255, 255)' },
  { name: 'menu',   type: 'dom',   selector: '.menu', text: 'File', click: '.open', waitMs: 200 },
  { name: 'count',  type: 'js',    expression: 'document.querySelectorAll("li").length', equals: 3 },
  { name: 'absent', type: 'dom',   selector: '.error', absent: true },
]
```

- `pixel`: sample the screenshot at `x,y` (0..1 relative, or ≥1 screenshot
  pixels). Viewport captures are in device pixels on HiDPI screens; `fullPage`
  captures at scale 1. Pixel checks share one screenshot taken at the first
  pixel check.
- `css`: computed style of the first match; `equals`, `matches` (regex), or
  `contains`. A missing selector fails with a note.
- `dom`: `text` is a substring test; `absent: true` asserts no match.
- `js`: `equals` deep-compares, `text` is a substring test, neither asserts
  truthy.
- `click` (`"selector"`, `{selector}`, or `{x,y}`) runs before its check.

## Dev loop (repeated testing against a dev server)

Keep **one tab per URL per conversation** and reuse it by `targetId`. Tabs are
conversation-scoped, so another conversation can have its own tab for the same
URL without appearing in your `duplicates`.

0. Health first: `fetch("/api/health")` in the page — 200 means the dev server
   and its API proxy are alive; a rejection or 0 means you are looking at a
   stale tab (the page still renders, but every request fails).
1. Before a round: `cdp_status` → when `duplicates` is non-empty, `cdp_close { url: '<url>', keep: 1 }` (`keep: 0` for a clean slate).
2. `cdp_open` → take the returned `targetId` and pass it to every later call.
   Passing a url instead picks the first matching tab owned by this
   conversation, which may be a stale one.
3. After editing source, never reload from inside `cdp_eval`:
   `cdp_open { url, reload: true }` reloads the tab in place (load awaited).
4. When the dev server is stopped its tabs are dead pages — closing your
   conversation's tabs is safe. While it runs, closing a tab only loses edits
   still in flight.

CLI equivalent, for your own shell: `node cdp-tabs.mjs [list|close] [--url s] [--id t] [--keep n] [--dry-run] [--port n]` (legacy port resolution, default
127.0.0.1:7311).
The CLI has no conversation context, so it lists and can close every tab;
agents should use the conversation-scoped `cdp_close` instead.

## Page navigation during `cdp_eval` (`-32000`)

An evaluation is bound to the JS context it started in. Any navigation destroys
that context and Chrome answers the pending call with:

```
Error: Inspected target navigated or closed (code -32000)
```

Triggers seen in practice:

- `location.reload()` / `location.href = ...` inside the expression itself — the
  navigation commits somewhere inside your `await`s, so it looks intermittent;
- a Vite / webpack HMR **full reload** while you are evaluating (typical when
  editing source and verifying in the same minute);
- the tab being closed or replaced by another `cdp_open`;
- a redirect / login bounce.

Rules:

1. Never reload from inside an expression. `cdp_open {url, reload:true}` refreshes
   the matching tab in place and waits for `Page.loadEventFired`; opening the same
   url without `reload` also navigates and waits. Inside a `cdp_batch`, a
   `goto {url}` or `reload {}` step is safe because the handler waits for load
   before continuing. Then run the evaluation in a separate step/call.
2. On `-32000`, retry once with the **shortest** expression that answers the
   question — replaying a long script re-sends its parameters and wastes tokens.
3. A hidden tab clamps page timers, so a long `await wait(...)` runs longer than
   it looks and is likelier to collide with a reload. See
   [Background windows and timer throttling](#background-windows-and-timer-throttling).

## Background windows and timer throttling

Chrome throttles a *hidden* page: timers clamp to ~1 s at once and to ~1/min
once the page has been hidden for a few minutes. "Hidden" covers both the parked
off-screen window and every tab that is not the active tab of its window — a tab
opened by `cdp_open` is hidden even while the window is on screen. A 200 ms
sleep then takes a second, and under the intensive tier a minute.

`start-cdp.bat` launches Chrome with the four flags above, which removes the
clamp. `cdp_status` reports what the first visible page really measures:

```json
{ "timers": { "visibility": "hidden", "hidden": true, "timerMs": 205, "clamped": false } }
```

`clamped: true` means this browser was started without those flags; its `hint`
says what to do. Waits that do not ride on a page timer stay correct either way:

- `waitMs` on `cdp_assert` and `cdp_eval`, and a `wait` step / per-step `waitMs`
  in `cdp_batch`, sleep **host-side**, never clamped;
- inside an expression, `await window.__cdpWait(ms)` uses a worker timer
  (MessageChannel fallback) instead of a page timer;
- `cdp_eval { unthrottleTimers: true }` patches `setTimeout` in that page for the
  rest of its life — `__cdpRestoreTimers()` undoes it — for app code that must
  keep its own timing.

## Notes

- **Windows reserved ports:** a port listed by `netsh int ipv4 show excludedportrange protocol=tcp` cannot be bound by any app (Hyper-V / WSL / Docker reserve large ranges that move between reboots). Dedicated conversation browsers ask the Host for a free loopback port from the OS, so they avoid the current exclusions automatically. Legacy mode still re-tries the port in `<profile>\cdp-port.txt`, the candidate list in `start-cdp.bat`, then the first bindable port (PowerShell `TcpListener`). The Host passes a free `DSH_CDP_PORT` to a dedicated launch.
- Call `cdp_status` first when unsure whether the browser is up. `ready:true`
  means the conversation's browser is running, even when the visible target
  list is empty (only the internal marker tab is open).
- A headless/OSR browser may return black frames; use a windowed browser for
  visual checks.
- Keep the window **off-screen**, not minimized: minimized Chrome stops
  compositing, so `Page.captureScreenshot` times out. The launcher parks it at
  `-16384,-16384` and never calls `Target.activateTarget` by default. Because
  that window is hidden, the anti-throttle flags in `start-cdp.bat` are what keep
  page timers honest — do not drop them when editing the launch line.
- Screenshots go to `<tmp>` unless `savePath` / `reportPath` is given.
- Conversation ownership state is
  `<state>\owners\<host>-<port>.json`; a corrupt file is treated as empty and is
  recreated on the next claim. Tabs opened before ownership existed (or by hand)
  are unowned and must be adopted by passing their `targetId`.
- Unit tests for ownership, scoped selection, session-browser identity/status,
  locks and error-log grouping/capture: `npm test` or
  `node test/run-tests.mjs`.
- The launcher defaults to `start-cdp.bat` beside the package (resolved from
  the package path, not an absolute config value). Override it with
  `config.launcher` or `DSH_CDP_LAUNCHER` if the launcher lives elsewhere.
