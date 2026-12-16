# Architecture

DSH Conversation Browser is a single DSH bundle with a Host half and a Web client half.
The Host registers the `cdp_*` tools and an authenticated HTTP control route;
the Client adds one composer-toolbar button. There is no build step and no
third-party runtime dependency.

## Module map

| File | Responsibility |
| --- | --- |
| `dsh/index.js` | Tool definitions, per-conversation port resolution, tab scope map, HTTP route wiring, system-prompt section. |
| `dsh/control.js` | Browser status and launch decisions, free-port allocation, launcher spawning, wait loop and the control route. |
| `dsh/session-browser.js` | Deterministic conversation token, profile directory, marker URL, port file and marker verification. |
| `dsh/browser-title.js` | Reads the conversation title and writes it into the marker tab at launch and after title changes. |
| `dsh/session-tabs.js` | Conversation-scoped tab resolution, visibility, adoption and close candidate selection; hides the marker tab. |
| `dsh/ownership.js` | Ownership store per browser port. |
| `dsh/cdp.js` | CDP HTTP/WebSocket client, screenshots, page checks, state paths and locks. |
| `dsh/batch.js` | Ordered in-page batch steps and output bounding. |
| `dsh/bounds.js` | Output clipping with saved full-value files. |
| `dsh/auth.js` | DSH browser-session cookie minting and login-page detection. |
| `dsh/error-log.js` | CDP incident logging: extract failures, surrounding model steps, 24-hour grouping. |
| `dsh/lockfile.js` | Cross-process file locks. |
| `client.js` | Composer-toolbar status/start button. |
| `start-cdp.bat`, `*.ps1`, `dsh-cdp-open.mjs` | Browser launcher and helper processes. |

## Per-conversation browser identity

A conversation is a DSH `Session`. Its browser identity is derived from the
Session id:

1. `sessionBrowserToken(sessionId)` hashes the id and keeps 24 hex characters.
2. `sessionBrowserProfileDir(sessionId)` maps that token to a directory below
   the state root (`%LOCALAPPDATA%\dsh-cdp-browser\profiles\<token>` by default;
   the state directory name is retained from before the project rename).
3. The launcher opens an internal page whose title is the conversation title
   and whose fragment carries the full token:
   `data:text/html,<title><encoded-title></title>#<token>` (the title is
   HTML-escaped, then percent-encoded). Without a title the page keeps the
   default `<title>DSH-CDP</title>`. The title is not part of the identity
   check.
4. The port is written to `<profile>/cdp-port.txt`.
5. Status checks and tool calls fetch `/json/list` and require the marker page
   before trusting the recorded port.

The port number alone is not identity: Windows can reuse a debug port for a
different browser later. The marker check catches that case, and errors tell the
model to call `cdp_start` instead of silently driving the wrong browser.

Because the token is deterministic, a browser started before a Host reload is
still recognized afterwards. The state root can be redirected with
`DSH_CDP_STATE_DIR` (useful for tests and isolated profiles).

## Launch flow

The button and the `cdp_start` tool both call `startBrowser()`:

1. Check whether this conversation's browser is already running by verifying
   its port and marker. If so, return it.
2. Ask the Host OS for a free loopback port with a Node `listen(0)` socket.
3. Spawn `cmd.exe /c start-cdp.bat` with:
   - `DSH_CDP_DEDICATED=1`
   - `DSH_CDP_PROFILE=<conversation profile>`
   - `DSH_CDP_START_URL=<marker URL>`
   - `DSH_CDP_PORT=<port chosen by the Host>`
4. In dedicated mode, the launcher skips every existing browser, starts
   Chrome/Edge off-screen with the anti-throttle flags, opens the marker page,
   writes the port file and exits. It does not open the DSH GUI.
5. The caller waits (the UI polls; `cdp_start` waits host-side) until the marker
   and `/json/version` answer.

## Window title

A Chrome window's title is its active tab's `document.title`. The dedicated
browser starts with the marker tab active and titled with the conversation
title, so its default window title matches the conversation. The Host listens
for `session/title` events and rewrites the marker tab's title over CDP when
the conversation is renamed or its generated title changes. Navigating or
switching to another page tab naturally makes the window title follow that
page.

`launches` in `control.js` holds per-conversation launch state so a double click
cannot start two browsers on the same profile; a failed launcher can be retried
immediately. Without a conversation id, the control route keeps the legacy
shared-browser behavior for manual callers.

## Tab ownership

All tabs in one browser are managed by a `SessionTabs` instance keyed by
`host:port`. The `OwnershipStore` file is
`<state>/owners/<host>-<port>.json`; ownership survives Host reloads.

- `cdp_open` and URL-based tools reuse only a tab owned by the calling
  conversation, otherwise they open a new one.
- Omitting both `targetId` and `url` selects the most recently used tab owned
  by that conversation.
- Unowned tabs are visible but not reused by URL until adopted by `targetId`.
- Another conversation's tab is hidden and requires `allSessions:true` to list
  or operate on.
- The internal marker tab is filtered from every public tab path.
- Child agents resolve to the top-level conversation id; side conversations and
  forks resolve separately.

Mouse input is serialized per browser port across processes while a tab is
activated and input is dispatched. Long-running CDP operations are queued
inside a Host instead of interleaving their commands.

## Subagent and source-session resolution

`conversationIdOf()` maps a subagent's session to its parent conversation so
delegated work shares the parent browser. The mapping is intentionally separate
from ownership: a subagent still has to follow the normal tab ownership rules
for the shared browser.

## Error-log pipeline

`installErrorLogging()` subscribes to committed `session/event` records. The
logger does not wrap tool execution and never modifies a tool result.

On a `tool/result` event:

1. Ignore tools whose name does not start with `cdp_`.
2. Decide whether the result is a failure: thrown tool errors, `cdp_batch` with
   `ok:false`, `cdp_start` with `running:false`, or `cdp_close` with at least one
   failed tab.
3. Walk the session log for the matching `tool/call` and the assistant message
   that issued it (`thoughtBefore`), plus the latest user message.
4. Append the record to the current 24-hour incident file. The active file is
   the newest valid incident whose `startedAt` is less than 24 hours old.
5. Keep the error pending in memory until the first assistant message after the
   error in the same turn (`thoughtAfter`), which is patched into the JSON file.
   A `turn/end` before that marks it unavailable.

The incident file is written under `<plugin>/cdp-errors/` by default. A lock
file in that directory serializes read-modify-write access between Hosts that
share the plugin. Exact fields and privacy notes are in
[cdp-errors/README.md](../cdp-errors/README.md).

## Extension surfaces

- **Tools** — `ctx.tools.register(tool)` for the eight `cdp_*` definitions.
- **Control route** — authenticated `POST /api/cdp-browser` with
  `{action:"status"|"start", sessionId}`; without `sessionId` it keeps legacy
  shared-browser semantics.
- **System prompt** — `ctx.systemPrompt.section({ name: "dsh-conversation-browser", ... })`
  adds the short usage policy and disappears when the plugin is disabled.
- **Client** — `client.js` is a Web client module registered through
  `conversation.input.right`; it only polls the route and never opens a CDP
  connection itself.

## Windows and sandbox notes

The CDP client is Node-only HTTP + WebSocket code using built-ins such as
`fetch`, `WebSocket`, `zlib` and `crypto`. There is no npm install step. The
browser launcher is Windows-specific: it runs through `cmd.exe` and
PowerShell helpers to find an installed Chrome/Edge, apply flags, and park the
window off-screen. On other platforms the tools can still connect to a browser
with an explicit `port`; automatic launch returns a clear "bundled launcher is
Windows-only" error.
