# Changelog

All notable changes to DSH Conversation Browser are documented here. This file follows
the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
earlier history is available in the repository's commit history.

## [0.7.0] - 2026-12-16

### Added

- The dedicated browser's default marker tab is now titled with the
  conversation title, so the window title matches the conversation. A fresh
  browser opens with that title, and renames or generated titles update the
  running marker tab over CDP without restarting the browser.
- Marker verification accepts the title-bearing marker page while still using
  only the conversation token as identity.

## [0.6.0] - 2026-12-16

### Added

- Token-efficiency guide with concrete compact-eval, batch and saved-script
  patterns.
- Model guidance to return only the needed fields from `cdp_eval` and to prefer
  batch/file workflows for multi-step work.

## [0.5.0] - 2026-12-16

### Added

- CDP error logging under `<plugin>/cdp-errors/incident-*.json`.
  - Errors within 24 hours of the incident's first error are grouped in one
    file; later errors start a new file.
  - Each record includes the tool call/arguments, result/error, session and
    latest user request, `thoughtBefore` and the next-step `thoughtAfter` in the
    same turn.
  - Thrown tool errors and ordinary `cdp_batch`/`cdp_start`/`cdp_close`
    failures are covered; normal assertion failures are not.
- Chinese README (`README.zh.md`).
- Detailed guides under `docs/`: usage reference, architecture and
  troubleshooting.
- `CONTRIBUTING.md`, `CHANGELOG.md`, and a GitHub-facing `.gitignore`.
- Package metadata for the GitHub repository (`repository`, `homepage`,
  `bugs`, author).

### Changed

- Project documentation is organized around a shorter GitHub README plus
  detailed reference guides.
- The project title is **DSH CDP Browser**; the package name, plugin row id and
  client module id remain `dsh-cdp-browser` for compatibility with existing
  installs.
- The local project folder is renamed from `dsh-cdp-browser-main` to
  `dsh-cdp-browser`.

### Removed

- Stale internal publishing/PR notes and the old registry-entry helper.

## [0.4.0] - 2026-12-16

### Added

- One on-demand Chrome/Edge browser per DSH conversation, with its own Chrome
  profile, OS-chosen debug port and marker tab.
- Marker verification before every tool call, so a reused port cannot point a
  conversation at another browser.
- Session-scoped composer-toolbar CDP button that shows and starts only the
  current conversation's browser.
- Conversation-scoped tab ownership, including subagent-to-top-level mapping.

### Changed

- Tools now default to the calling conversation's browser; the shared browser on
  port 7311 is a legacy manual mode requiring an explicit `port`.
- The launcher starts dedicated browsers off-screen without opening the DSH GUI.

### Removed

- The startup/disconnected popup notice; the composer button is the only status
  surface.
