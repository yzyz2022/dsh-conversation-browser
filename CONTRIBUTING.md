# Contributing

Thanks for helping improve DSH Conversation Browser. This repository is a DSH bundle:
there is no build step and no third-party runtime dependency.

## Development setup

Requirements:

- Node.js 22 or newer.
- A DSH profile where you can install a local bundle.
- Windows with Chrome or Edge for exercising the bundled launcher.
- Chrome/Edge on any OS if you only test CDP operations against an explicit
  port.

To test the plugin in DSH, install the checkout into a profile:

```sh
dsh plugin --profile <profile> add link:/absolute/path/to/dsh-conversation-browser
```

Or use **Plugins → Add plugin** with the local directory. After changing Host
or Client files, recompose the profile or toggle the plugin on the Plugins page.
Client changes also reach open pages through DSH's client HMR when the profile
watcher is running.

## Tests

```sh
npm test
# or, for sandboxes where node --test cannot spawn child processes:
node test/run-tests.mjs
```

Current coverage:

- `test/session-browser.test.mjs` — conversation identity, profile/port
  verification, status.
- `test/browser-title.test.mjs` — conversation title lookup, marker-tab title
  updates and rename-event handling.
- `test/session-tabs.test.mjs` — tab ownership, scoped resolution, marker-tab
  filtering, subagent mapping.
- `test/lockfile.test.mjs` — cross-process locks and stale-lock cleanup.
- `test/error-log.test.mjs` — failure classification, 24-hour incident
  grouping and before/after-thought capture.

Run the suite before opening a pull request. When changing launcher behavior,
also verify against a real DSH profile: start a conversation browser, check
`cdp_status`, open a page, run a batch, and close its tab. On a shared Windows
machine, avoid killing unrelated browsers.

## Code layout

- `dsh/index.js` — tool definitions and Host wiring.
- `dsh/control.js` — status/start decisions and control route.
- `dsh/session-browser.js` — per-conversation identity.
- `dsh/browser-title.js` — conversation-title lookup and marker-tab title sync.
- `dsh/session-tabs.js`, `dsh/ownership.js` — conversation-scoped tabs.
- `dsh/cdp.js` — CDP client and browser helpers.
- `dsh/batch.js` — batch step runner.
- `dsh/error-log.js` — CDP incident logging.
- `client.js` — Web composer-toolbar button.
- `start-cdp.bat`, `dsh-cdp-*.ps1`, `dsh-cdp-open.mjs` — Windows launcher and
  login helpers.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design rationale and
[docs/USAGE.md](docs/USAGE.md) for user-facing behavior.

## Documentation and metadata

- User-facing changes should update `README.md`, `README.zh.md`, and the
  relevant guide under `docs/`.
- Tool descriptions are part of the model-facing documentation. Keep them in
  sync with `cdp.js`/`index.js` behavior.
- Plugin display strings are in `client.js` (English and Chinese toolbar labels)
  and `locale/en.json` / `locale/zh.json` (plugin-manager metadata).
- Keep `package.json`'s `files` list current whenever you add a runtime file or
  documentation directory.
- The version appears in `package.json` and `CHANGELOG.md`; the error-log
  `plugin.version` is read from `package.json` at runtime.

## Release checklist

1. Bump the version in `package.json`.
2. Add or update the matching entry in `CHANGELOG.md`.
3. Run the full test suite.
4. Verify `git status` contains no `cdp-errors/incident-*.json`, browser state,
   screenshots, or local profile files.
5. Run `npm pack --dry-run` and confirm the published file list contains the
   runtime modules, locales, icon, README files, docs, and `start-cdp.bat`.
6. Commit, tag and push the release. Create the GitHub Release from the tag and
   summarize the changes from the changelog.
7. If the profile install is a local `link:`, remember that it follows the
   checkout directly; a GitHub install needs a new version or a reinstall.

## GitHub repository metadata

- Repository: `https://github.com/yzyz2022/dsh-conversation-browser`
- Package/bundle name: `dsh-conversation-browser`
- License: MIT
- Keep the GitHub topic `dsh-plugin` so the repository is discoverable.
- The detailed tool reference is in English; the README has an English and a
  Chinese landing page. Keep the Chinese README aligned with major feature and
  install changes.

## Marketplace listing (optional)

For the community DSH plugin list, add one entry under its
**Tools & Capabilities / 工具与能力** category:

```markdown
- [yzyz2022/dsh-conversation-browser](https://github.com/yzyz2022/dsh-conversation-browser) - Per-conversation CDP browser automation for DeepSeek Harness, with batch actions, screenshots, assertions and 24-hour error logs for AI analysis.
```

```markdown
- [yzyz2022/dsh-conversation-browser](https://github.com/yzyz2022/dsh-conversation-browser) — 为每个 DeepSeek Harness 对话提供独立的 CDP 浏览器，支持批量操作、截图、断言和便于 AI 分析的 24 小时报错记录。
```

Do not submit marketing language. Follow that repository's current
`contributing.md`; its schema and category names may change.

## License

By contributing, you agree that your contributions are licensed under the MIT
license in this repository.
