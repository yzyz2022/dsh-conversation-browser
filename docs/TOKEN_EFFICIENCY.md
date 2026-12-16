# Token efficiency and CLI

DSH Conversation Browser is **tool-based**, not a general CLI. Its main interface
is the eight `cdp_*` tools. `cdp_eval` is one of those tools, not the CLI.

The one real CLI in this repository is `cdp-tabs.mjs`, which lists and closes
tabs from a shell. It does not evaluate page JavaScript or expose the full tool
set. The toolset is designed for agents: the model calls a tool directly instead
of spawning a CLI process through the shell.

## What already saves tokens

### 1. Return only the data you need from `cdp_eval`

The shape of a `cdp_eval` result is just `{value, type}`. Use an IIFE or a small
expression that maps only the needed fields instead of returning
`outerHTML`, `document.body.innerText`, or a raw DOM dump.

```js
// Good: compact, purpose-built shape
(() => {
  const d = document.querySelector('.app-frame').contentDocument
  return {
    buttons: [...d.querySelectorAll('button')].map((b) => b.getAttribute('title') || b.textContent?.trim().slice(0, 20)),
    toolbarClasses: [...d.querySelectorAll('[class*="toolbar"]')].map((e) => e.className),
  }
})()
```

A full HTML dump for the same page can be thousands of characters longer.
When the page is long or the query can be reused, move the expression to a file
and call `cdp_eval { file, args }` (or an `eval` step with `file` in
`cdp_batch`). The source is then not resent on every call.

### 2. Use `cdp_batch` for multi-step work

`cdp_batch` runs ordered steps against one tab over one CDP connection. Instead
of five tool calls (and five result envelopes), one call can click, wait for
text, read, assert, and screenshot. Earlier step values are returned only up to
`maxChars`; set `stopOnError:false` when you want all steps attempted.

### 3. Prefer `read` and `snapshot` over raw HTML

- `read` extracts a compact markdown view of the page's main content.
- `snapshot` returns a flattened accessibility outline instead of raw DOM.
- Use `cdp_eval` only for the specific data those two do not expose.

### 4. Bound large outputs

`cdp_eval` and `cdp_batch` default to `maxChars: 8000` per value. The result
contains a preview and, when truncated, the path of a temp file with the full
value. Read that file only when the task actually needs the full data. Set
`maxChars: 0` only when you need the complete value in the tool result.

### 5. Use assertions instead of screenshots for pass/fail

`cdp_assert` returns a compact `{passed, failed, total, results}` summary. Use
`cdp_shot` only when a human or a vision-capable model needs to look at the
pixels, and use `shot:false` (the default) when only assertions are needed.

### 6. Keep the tab stable

Pass the `targetId` from `cdp_open`/`cdp_status` to later calls, or use the
conversation's most recently used tab. Re-resolving by URL can select a stale
tab, and retrying a long expression after a page navigation duplicates both the
input and the result.

## Does the plugin avoid all tokens? No

The eight tool schemas (descriptions and parameters) are still sent to the model
in the tool list. That is a fixed cost, and a shell-only CLI can avoid part of
it if the model can discover the CLI without large tool schemas. That is a
different trade-off:

- A shell CLI adds a `pwsh`/shell call, command quoting, discovery/help text, and
  often an approval conversation.
- Direct tools let the model call the browser operation without a shell hop and
  let DSH present structured schemas and rendered results.
- The token savings in this plugin come from **compact output, fewer round
  trips, reused scripts, bounded values and assertions** — not from pretending
  the tool definitions are free.

For the work pattern in your example (`eval` a small projection of the DOM, read
the result, then inspect one more targeted slice), the plugin is already in the
token-saving shape. Use `cdp_eval` for that projection, `cdp_batch` when it is
more than one step, and a file script when the projection will be repeated.

## CLI usage

The only standalone CLI is for tab management:

```sh
node cdp-tabs.mjs list
node cdp-tabs.mjs close --url localhost:5173 --keep 1
```

It connects to a manually selected debug port and has no conversation context,
so agents should continue to use `cdp_status` and `cdp_close` inside DSH.

If you need a full standalone CLI that drives pages (`eval`, `open`, `batch`,
`screenshot`, ...), it can be added as a separate entry point. It would be a
new interface, not the current DSH toolset, and should be benchmarked against
the direct-tool workflow before replacing it.
