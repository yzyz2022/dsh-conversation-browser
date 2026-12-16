# DSH Conversation Browser

[English](README.md) | [中文](README.zh.md)

This repository is a heavily reworked derivative of [zaiwenJ/dsh-cdp-browser](https://github.com/zaiwenJ/dsh-cdp-browser).

Per-conversation Chrome/Edge automation for **DeepSeek Harness (DSH)** over the Chrome DevTools Protocol.

Every conversation can get its own on-demand browser — an isolated Chrome profile, debug port and marker tab — and drive it with eight `cdp_*` tools. A composer-toolbar button shows and starts that conversation's browser. No approval required, no vision model, no npm dependencies and no build step are needed.

## Highlights

- **One browser per conversation by default.** Cookies, localStorage, logins
  and window focus are isolated. A stale debug port is rejected unless the
  browser contains this conversation's marker tab.
- **The toolbar button is the status surface.** It shows the current
  conversation's state (`Start CDP` / `CDP on`, or `启动 CDP` / `CDP 已开` in
  Chinese) and starts that browser on click. There is no startup popup.
- **Useful browser tools.** Navigate, run page JavaScript, take PNG screenshots,
  click/fill, read the page, snapshot the accessibility tree, and run
  deterministic pixel/CSS/DOM/JS assertions.
- **Token-saving workflows.** `cdp_batch` runs ordered steps on one tab in one
  call; saved JS files can be run with `cdp_eval { file, args }`.
- **Conversation-scoped tabs.** Within a browser, tabs are owned by the
  conversation that opened or adopted them. Other conversations' tabs stay
  hidden unless `allSessions:true` is passed.
- **Conversation-titled default window.** The internal marker tab carries the
  conversation title, and follows renames or a newly generated title, so a
  freshly started browser window is named after its conversation instead of a
  generic marker title.
- **Error logs for AI analysis.** Failed CDP tool calls are appended to
  `cdp-errors/incident-*.json` with the call, its result, the latest user
  request and the surrounding model steps. Errors within 24 hours share one
  file.
- **Friendly to the Harness sandbox.** The tools are plain HTTP + WebSocket I/O
  with Node built-ins. The only process the plugin starts is the bundled
  `start-cdp.bat` launcher, on an explicit click or `cdp_start` call.

## Requirements

- DeepSeek Harness with bundle/plugin support.
- Node.js 22 or newer.
- Chrome or Edge.
- **Windows** is required to launch browsers through the bundled
  `start-cdp.bat`. The CDP tools themselves can still target a manually started
  browser with an explicit `port`, but the dedicated launcher is Windows-only.
- No npm dependencies and no build step.

## Installation

From GitHub:

```sh
dsh plugin --profile <profile> add github:yzyz2022/dsh-conversation-browser
```

Replace `<profile>` with your DSH profile name (`web`, `desktop`, or a custom
profile). Then make sure `dsh-conversation-browser` is enabled in the Plugins page; DSH
may ask you to recompose or restart the profile.

In the DSH Web/Desktop UI, **Plugins → Add plugin** can also install a local
checkout of this repository. A local install links the directory, so changes are
picked up after recomposing the profile.

After installation, the plugin exposes the `cdp_*` tools and one session-scoped
button in the conversation composer toolbar.

## Quick start

1. Open a conversation and click **Start CDP** (or call `cdp_start`). The
   conversation's own browser starts off-screen and opens only an internal
   marker tab titled with the conversation title.
2. Run `cdp_status` and check `ready: true`.
3. Open a page and drive it:

```text
cdp_open   { "url": "http://localhost:5173/" }
cdp_eval   { "expression": "document.title" }
cdp_assert { "checks": [{ "name": "title", "type": "dom", "selector": "h1", "text": "Dashboard" }] }
```

The browser is intentionally off-screen. It does not open the DSH GUI and does
not appear in the foreground; reads, clicks and screenshots work without
focusing it.

## Tools

| Tool           | Purpose                                                                                                                                     |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `cdp_status` | Start here. List this conversation's tabs and browser version;`ready:true` means the browser is up even if only the marker tab exists.    |
| `cdp_open`   | Open or reuse a conversation-owned tab for a URL; inject the DSH browser-session cookie for DSH login pages.                                |
| `cdp_batch`  | Run ordered steps in one call on one tab: eval, click, fill, type, press, hover, goto, reload, wait, waitFor, read, snapshot, assert, shot. |
| `cdp_eval`   | Evaluate JavaScript with console semantics; run saved JS files with`file` + `args`.                                                     |
| `cdp_shot`   | Save a viewport or full-page PNG; returns`{path,width,height,bytes}`.                                                                     |
| `cdp_assert` | Run pixel, CSS, DOM and JS checks with optional click/wait steps.                                                                           |
| `cdp_close`  | Close this conversation's tabs by URL/target id, with`keep` and `dryRun`.                                                               |
| `cdp_start`  | Start this conversation's own browser through`start-cdp.bat` and wait for the marker-verified port.                                       |

The tool descriptions carry the full parameter documentation the model sees.
See the [usage reference](docs/USAGE.md) for batch examples, the assertion
schema, the saved-script API and the dev loop.

## Token efficiency

The plugin is tool-based, not a general CLI; `cdp_eval` is one of its tools.
Its compact `{value,type}` result is the main token saver when the JS expression
returns only the fields you need instead of dumping HTML or the whole DOM.
`cdp_batch` combines multiple steps, saved JS files avoid resending source,
`read` and `snapshot` replace raw page dumps, and `maxChars` bounds large values.
The eight tool schemas still have a fixed context cost. See
[docs/TOKEN_EFFICIENCY.md](docs/TOKEN_EFFICIENCY.md) for the trade-offs and
examples, including the difference from `chrome-devtools-cli`.

## Conversation isolation

- Each conversation's browser has a deterministic identity derived from its
  Session id. Chrome profiles live under
  `%LOCALAPPDATA%\dsh-cdp-browser\profiles\<session-hash>` (override the state
  root with `DSH_CDP_STATE_DIR`). The state root keeps the old
  `dsh-cdp-browser` name so existing profiles and running browsers survive the
  project rename.
- The Host asks the OS for a free loopback port for each launch. The port is
  recorded in that profile's `cdp-port.txt` and verified against a marker tab
  whose URL contains the conversation token. If the port now belongs to a
  different browser, the tool refuses it and asks you to restart this
  conversation's browser.
- The marker tab is filtered out of `cdp_status`, target selection and
  `cdp_close`.
- Subagents resolve to the top-level conversation they belong to and share its
  browser. Side conversations, forks and rewinds are separate Sessions and get
  their own browser.
- Tab ownership is stored per browser port under
  `%LOCALAPPDATA%\dsh-cdp-browser\owners\<host>-<port>.json`.
- The composer button polls only the current conversation. Other DSH Hosts or
  profiles must reload/update the plugin themselves.

## Error logs

Every failed `cdp_*` tool call is appended to a JSON incident file under the
plugin's `cdp-errors/` folder:

```text
<plugin-folder>/cdp-errors/incident-<UTC timestamp>.json
```

- Errors within **24 hours of the incident's first error** share one file; the
  next error after `expiresAt` starts a new file. Old files are not deleted
  automatically.
- Each record includes the tool call and arguments, the raw result/error, the
  session and latest user request, `thoughtBefore` (the assistant step that
  issued the call), and `thoughtAfter` (the next assistant step in the same
  turn).
- Thrown tool errors plus ordinary failures from `cdp_batch` (`ok:false`),
  `cdp_start` (`running:false`) and `cdp_close` (failed tabs) are recorded.
  Normal assertion check failures are test results, not tool errors.
- The files contain user requests and model reasoning. Review them before
  sharing. Long strings are clipped at 40000 characters with a visible marker.

See the [error-log reference](cdp-errors/README.md) (Chinese) and the
[usage reference](docs/USAGE.md#cdp-error-logs-for-ai-analysis).

## Configuration

- `config.launcher` or `DSH_CDP_LAUNCHER` — path to the launcher. Defaults to
  `start-cdp.bat` beside the package.
- `DSH_CDP_STATE_DIR` — browser state root. Default:
  `%LOCALAPPDATA%\dsh-cdp-browser`.
- `DSH_CDP_ERROR_DIR` — incident-log directory. Default: `cdp-errors/` beside
  the plugin.
- Legacy shared browser: double-clicking `start-cdp.bat` without a dedicated
  session still starts/reuses the shared browser on `127.0.0.1:7311` and opens
  the DSH GUI. The conversation tools do not use it by default; pass
  `port: 7311` explicitly to target it.

## Documentation

- [Usage and reference](docs/USAGE.md) — every tool, batch/script details,
  assertions, timers, navigation behavior and the dev loop.
- [Token efficiency and CLI](docs/TOKEN_EFFICIENCY.md) — what saves tokens,
  what does not, and the small tab-management CLI.
- [Architecture](docs/ARCHITECTURE.md) — per-conversation identity, launcher
  flow, tab ownership, locks and error-log pipeline.
- [Troubleshooting](docs/TROUBLESHOOTING.md) — common browser, login, sandbox
  and timer problems.
- [Contributing](CONTRIBUTING.md) — development, tests and release steps.
- [Changelog](CHANGELOG.md) — notable versions.
- [Error-log guide](cdp-errors/README.md) — folder format and how to submit it
  to an AI.
- [中文说明](README.zh.md) — Chinese overview and quick start.

## Development

```sh
npm test
# or, in sandboxes where the Node test runner cannot spawn child processes:
node test/run-tests.mjs
```

The unit tests cover browser identity/status and title sync, scoped tabs,
ownership, file locks and CDP error-log grouping/capture. The repository has no
build step.

## License

[MIT](LICENSE)
