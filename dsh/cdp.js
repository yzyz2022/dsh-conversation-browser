// Zero-dependency CDP engine for a browser that is ALREADY running with
// --remote-debugging-port. Talks HTTP (target list / new tab) and a raw
// WebSocket (per-page CDP session) using Node built-ins only: global fetch,
// global WebSocket (Node >= 22), node:zlib, node:fs, node:path.
//
// Design rule: NO child_process anywhere. The whole point of this package is
// that it works in a sandbox that forbids spawning/piping — connecting to a
// browser the user started themselves needs no spawn and therefore no
// approval at use time.
import { inflateSync } from 'node:zlib'
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, readFileSync } from 'node:fs'
import { withFileLock, withLocalLock } from './lockfile.js'

// The CDP port is not a constant: Windows reserved ranges (Hyper-V / WSL /
// Docker) move between reboots and swallow once-working ports. start-cdp.bat
// records the port it actually bound in <profile>/cdp-port.txt; read that,
// then fall back to DSH_CDP_PORT, then to 7311.
export const PORT_FILE = 'cdp-port.txt'
export const FALLBACK_PORT = 7311

/** Directory of the dedicated CDP browser profile (and of its state files). */
export function browserProfileDir() {
  if (process.env.DSH_CDP_PROFILE) return process.env.DSH_CDP_PROFILE
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'dsh-cdp-chrome')
  if (process.env.DSH_HOME) return join(process.env.DSH_HOME, 'dsh-cdp-chrome')
  return join(tmpdir(), 'dsh-cdp-chrome')
}

/** Plugin-owned state shared by all browsers (ownership records, per-port locks). */
export function stateDirectory() {
  if (process.env.DSH_CDP_STATE_DIR) return process.env.DSH_CDP_STATE_DIR
  if (process.env.LOCALAPPDATA) return join(process.env.LOCALAPPDATA, 'dsh-cdp-browser')
  if (process.env.DSH_HOME) return join(process.env.DSH_HOME, 'dsh-cdp-browser')
  return join(tmpdir(), 'dsh-cdp-browser')
}

let portCache = { at: 0, value: FALLBACK_PORT }

export function resolvePort() {
  const envPort = Number(process.env.DSH_CDP_PORT)
  if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) return envPort
  const now = Date.now()
  if (now - portCache.at < 2000) return portCache.value
  let value = FALLBACK_PORT
  try {
    const n = Number(readFileSync(join(browserProfileDir(), PORT_FILE), 'utf8').trim())
    if (Number.isInteger(n) && n > 0 && n < 65536) value = n
  } catch {
    // no recording yet: keep the fallback
  }
  portCache = { at: now, value }
  return value
}

export const DEFAULTS = {
  host: '127.0.0.1',
  get port() {
    return resolvePort()
  },
}

// Launch guidance rides along in tool descriptions and error messages, so an
// agent that hits "no browser answering" knows to start this conversation's
// browser. Generic guidance lives here; launchHint() adds the machine-specific
// launcher configured for this install.
export const LAUNCH_HINT = (host = DEFAULTS.host, port = DEFAULTS.port) =>
  `No browser is answering on http://${host}:${port}. Call cdp_start (or click the CDP button in the composer toolbar) ` +
  `to launch this conversation's own browser. To target another browser, start it with ` +
  `--remote-debugging-port=${port} --remote-allow-origins=* --user-data-dir=<dir> and pass port: ${port} explicitly.`

// Replaced by apply() with the machine-specific hint so error messages and
// tool descriptions stay in sync.
let activeHint = LAUNCH_HINT()
export const setLaunchHint = (hint) => {
  if (typeof hint === 'string' && hint.trim()) activeHint = hint
}

/**
 * Generic LAUNCH_HINT plus the one machine-specific fact worth carrying: the
 * path of a `start-cdp.bat` launcher supplied by config or found in cwd.
 * Kept short on purpose — this text is repeated in the tool schema.
 */
export function launchHint(host = DEFAULTS.host, port = DEFAULTS.port, { launcher, cwd } = {}) {
  const bat =
    typeof launcher === 'string' && launcher && existsSync(launcher)
      ? launcher
      : cwd && existsSync(join(cwd, 'start-cdp.bat'))
        ? join(cwd, 'start-cdp.bat')
        : null
  if (!bat) return LAUNCH_HINT(host, port)
  return (
    `No browser is answering on http://${host}:${port}. Call cdp_start to launch ${bat} ` +
    `for this conversation (its own profile/port, off-screen, anti-throttle flags, marker tab, no DSH GUI), ` +
    `or click the CDP button in the composer toolbar; then retry cdp_status. ` +
    `If a browser is already open without the debug port, use a separate --user-data-dir or pass port explicitly.`
  )
}

/** Per-request deadline: a mute browser must fail instead of hanging until the tool budget ends. */
export const REQUEST_TIMEOUT_MS = 10000

export async function fetchJson(url, { init, signal, timeoutMs = REQUEST_TIMEOUT_MS, hint = activeHint } = {}) {
  let res
  try {
    res = await fetch(url, { ...init, signal: signal ?? AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    if (err?.name === 'AbortError') throw err
    if (err?.cause?.code === 'ECONNREFUSED' || err?.cause?.code === 'ENOTFOUND') {
      throw new Error(hint)
    }
    if (err?.name === 'TimeoutError') {
      throw new Error(`the CDP endpoint did not answer within ${timeoutMs}ms — the debug port is stale or the browser is wedged; restart the browser\n${hint}`)
    }
    throw new Error(`${hint}\n(underlying error: ${err.message})`)
  }
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} for ${url}`)
    err.status = res.status
    throw err
  }
  return res.json()
}

export async function targets({ host = DEFAULTS.host, port = DEFAULTS.port } = {}) {
  return fetchJson(`http://${host}:${port}/json/list`)
}

export async function browserInfo({ host = DEFAULTS.host, port = DEFAULTS.port } = {}) {
  return fetchJson(`http://${host}:${port}/json/version`).catch(() => null)
}

const PUT_VERB_BLOCKED = new Set([400, 404, 405])

export async function openTarget(url, { host = DEFAULTS.host, port = DEFAULTS.port, preferExisting = true } = {}) {
  const list = await targets({ host, port })
  const pages = list.filter((t) => t.type === 'page')
  if (preferExisting) {
    const exact = pages.find((t) => t.url === url)
    if (exact) return exact
    const prefix = pages.find((t) => t.url.startsWith(url))
    if (prefix) return prefix
  }
  // Create the tab in the BACKGROUND. HTTP /json/new activates its window,
  // which raises a minimized Chrome; Target.createTarget({background:true})
  // adds the tab without touching focus or window state.
  const background = await createTargetInBackground(url, { host, port }).catch(() => null)
  if (background) return background
  // Fallback for builds without browser-level Target support: /json/new may
  // raise the window, but it still creates the tab.
  const spec = `http://${host}:${port}/json/new?${encodeURIComponent(url)}`
  try {
    return await fetchJson(spec, { init: { method: 'PUT' } })
  } catch (err) {
    // The GET fallback is verb-specific (some builds accept only GET), not a
    // retry for every failure: timeouts and 5xx surface unchanged.
    if (!PUT_VERB_BLOCKED.has(err.status ?? -1)) throw err
    return fetchJson(spec)
  }
}

/** Poll /json/list until the target disappears (Chrome closes asynchronously). */
async function waitGone(targetId, { host, port }, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const list = await targets({ host, port }).catch(() => [])
    if (!list.some((t) => t.id === targetId)) return true
    if (Date.now() > deadline) return false
    await sleep(50)
  }
}
/**
 * Close one page target. /json/close answers with plain text ("Target is
 * closing"), not JSON, so it gets its own request path instead of fetchJson.
 */
export async function closeTarget(targetId, { host = DEFAULTS.host, port = DEFAULTS.port, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const spec = `http://${host}:${port}/json/close/${targetId}`
  for (const method of ['GET', 'PUT']) {
    let res
    try {
      res = await fetch(spec, { method, signal: AbortSignal.timeout(timeoutMs) })
    } catch {
      continue
    }
    await res.text().catch(() => '')
    if (res.ok) return await waitGone(targetId, { host, port })
    // 400/404/405 mean this build wants the other verb; anything else is final.
    if (![400, 404, 405].includes(res.status)) return false
  }
  return false
}

/** The page tab showing `url` (exact match first, then prefix). */
export function findPage(list, url) {
  const pages = list.filter((t) => t.type === 'page')
  return pages.find((t) => t.url === url) ?? pages.find((t) => (t.url ?? '').startsWith(url)) ?? null
}

/**
 * Reload the tab already showing `url` in place (Page.navigate to the same
 * url; the load event is awaited). Returns the refreshed target record, or
 * null when no tab matches.
 */
export async function reloadTarget(url, { host = DEFAULTS.host, port = DEFAULTS.port, signal } = {}) {
  const before = findPage(await targets({ host, port }), url)
  if (!before) return null
  await withPage(url, async (page) => { await page.navigate(url, { settleMs: 0 }) }, { host, port, signal })
  const after = await targets({ host, port })
  return after.find((t) => t.id === before.id) ?? before
}
/**
 * Create a page tab without activating the browser window, then return its
 * target record (id + websocket url) exactly like /json/new would.
 */
async function createTargetInBackground(url, { host, port }) {
  const info = await browserInfo({ host, port })
  if (!info?.webSocketDebuggerUrl) return null
  const browser = await Cdp.connect(info.webSocketDebuggerUrl)
  try {
    const { targetId } = await browser.send(
      'Target.createTarget',
      { url, background: true, newWindow: false },
      10000
    )
    if (!targetId) return null
    const deadline = Date.now() + 3000
    for (;;) {
      const list = await targets({ host, port })
      const found = list.find((t) => t.id === targetId)
      if (found) return found
      if (Date.now() > deadline) break
      await sleep(50)
    }
    // The target exists; /json/list was just slow to catch up.
    return {
      id: targetId,
      type: 'page',
      title: '',
      url,
      webSocketDebuggerUrl: `ws://${host}:${port}/devtools/page/${targetId}`,
    }
  } finally {
    browser.close()
  }
}

// ---------------------------------------------------------------------------
// Page-side helpers for file scripts and batch actions. They are authored as
// ordinary functions so their source can be injected into the page. They must
// only use browser globals (document, window, HTMLInputElement, ...) — never
// values from this Node module — so keep them self-contained.
// ---------------------------------------------------------------------------

function __dshQuery(selector) {
  const el = document.querySelector(selector)
  if (!el) throw new Error('no element matches ' + selector)
  return el
}

function __dshFill(el, value) {
  const tag = el.tagName.toLowerCase()
  if (tag === 'input' && el.type === 'file') throw new Error('fill cannot set a file input')
  if (tag === 'select') {
    const wanted = String(value)
    const options = Array.from(el.options || [])
    const option =
      options.find((o) => o.value === wanted) ||
      options.find((o) => (o.textContent || '').trim() === wanted.trim())
    if (!option) throw new Error('select has no option matching ' + JSON.stringify(wanted))
    el.focus()
    el.value = option.value
    el.dispatchEvent(new Event('input', { bubbles: true }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { tag, value: option.value }
  }
  if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
    const text = String(value).trim().toLowerCase()
    const want = value === true || text === 'true' || text === '1' || text === 'on' || text === 'yes'
    if (el.type === 'radio') {
      if (want && !el.checked) el.click()
      else if (!want && el.checked) throw new Error('cannot uncheck a radio button')
    } else if (el.checked !== want) {
      el.click()
    }
    return { tag, checked: el.checked }
  }
  if (tag === 'input' || tag === 'textarea') {
    el.focus()
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    const desc = Object.getOwnPropertyDescriptor(proto, 'value')
    if (desc && desc.set) desc.set.call(el, String(value))
    else el.value = String(value)
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) }))
    el.dispatchEvent(new Event('change', { bubbles: true }))
    return { tag }
  }
  if (el.isContentEditable) {
    el.focus()
    el.textContent = String(value)
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: String(value) }))
    return { tag }
  }
  throw new Error(
    'fill needs an input, textarea, select, checkbox, radio, or contenteditable element; got ' + tag
  )
}

function __dshWait(ms) {
  const delay = Math.max(0, Number(ms) || 0)
  if (typeof window.__cdpWait === 'function') return window.__cdpWait(delay)
  return new Promise((resolve) => setTimeout(resolve, delay))
}

async function __dshWaitForSelector(selector, timeoutMs = 10000) {
  const end = performance.now() + Number(timeoutMs || 0)
  for (;;) {
    if (document.querySelector(selector)) return true
    if (performance.now() >= end) {
      throw new Error('selector ' + selector + ' did not appear within ' + timeoutMs + 'ms')
    }
    await __dshWait(50)
  }
}

async function __dshWaitForText(text, timeoutMs = 10000) {
  const needle = String(text)
  const end = performance.now() + Number(timeoutMs || 0)
  for (;;) {
    const body = document.body
    if (body && (body.innerText || '').includes(needle)) return true
    if (performance.now() >= end) {
      throw new Error('text ' + JSON.stringify(needle) + ' did not appear within ' + timeoutMs + 'ms')
    }
    await __dshWait(50)
  }
}

/**
 * Wrap a saved JS file as the body of an async function, with the same `ctx`
 * helpers the CLI's run-script provides. `return` works at the top level and
 * awaits settle it; a file kept out of the prompt this way is not re-sent on
 * every run.
 *
 * installScriptHelpers(page) must run first: the helpers live on window so the
 * wrapper adds only one line before user code. Because that line carries the
 * wrapper prefix too, line numbers in error stacks match the file itself.
 */
export function buildScriptExpression(code, args = {}, { filename } = {}) {
  const source = String(code ?? '').replace(/^\uFEFF/u, '')
  const sourceUrl = filename ? `\n//# sourceURL=${String(filename).replace(/[\r\n]/gu, '')}` : ''
  const helpers = 'window.__dshScriptHelpers'
  return `(async (ctx) => {${source}
})({
  args: ${JSON.stringify(args ?? {})},
  wait: ${helpers}.wait,
  waitForSelector: ${helpers}.waitForSelector,
  waitForText: ${helpers}.waitForText,
  click: ${helpers}.click,
  fill: ${helpers}.fill,
})${sourceUrl}`
}

const NAMED_KEYS = (() => {
  const defs = {
    Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
    Tab: { key: 'Tab', code: 'Tab', vk: 9 },
    Escape: { key: 'Escape', code: 'Escape', vk: 27 },
    Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
    Delete: { key: 'Delete', code: 'Delete', vk: 46 },
    Insert: { key: 'Insert', code: 'Insert', vk: 45 },
    ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
    ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
    ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
    ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
    Home: { key: 'Home', code: 'Home', vk: 36 },
    End: { key: 'End', code: 'End', vk: 35 },
    PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
    PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
    Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  }
  for (let i = 1; i <= 12; i++) defs['F' + i] = { key: 'F' + i, code: 'F' + i, vk: 111 + i }
  return defs
})()

const KEY_ALIASES = {
  esc: 'Escape',
  return: 'Enter',
  del: 'Delete',
  spacebar: 'Space',
  left: 'ArrowLeft',
  right: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
}

const NAMED_KEY_BY_LOWER = (() => {
  const map = new Map()
  for (const [name, def] of Object.entries(NAMED_KEYS)) map.set(name.toLowerCase(), def)
  for (const [alias, name] of Object.entries(KEY_ALIASES)) map.set(alias, NAMED_KEYS[name])
  return map
})()

const SHIFTED_DIGITS = { 1: '!', 2: '@', 3: '#', 4: '$', 5: '%', 6: '^', 7: '&', 8: '*', 9: '(', 0: ')' }

/** Turn "Control+A" / "Enter" into Input.dispatchKeyEvent parameters. */
export function parseKeySpec(input) {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('press needs a key such as Enter, Tab, Escape, ArrowDown, or Control+A')
  const parts = raw.split('+').map((s) => s.trim())
  const keyPart = parts.pop()
  if (!keyPart) throw new Error('press needs a key after +')
  let modifiers = 0
  for (const part of parts) {
    const p = part.toLowerCase()
    if (p === 'alt' || p === 'option') modifiers |= 1
    else if (p === 'control' || p === 'ctrl') modifiers |= 2
    else if (p === 'meta' || p === 'cmd' || p === 'command') modifiers |= 4
    else if (p === 'shift') modifiers |= 8
    else if (p === '') continue
    else throw new Error('unknown key modifier ' + JSON.stringify(part))
  }
  const lower = keyPart.toLowerCase()
  let def = NAMED_KEY_BY_LOWER.get(lower)
  if (!def) {
    if (/^[a-z]$/iu.test(keyPart)) {
      const upper = keyPart.toUpperCase()
      def = { key: lower, code: 'Key' + upper, vk: upper.charCodeAt(0), text: lower }
    } else if (/^[0-9]$/u.test(keyPart)) {
      def = { key: keyPart, code: 'Digit' + keyPart, vk: keyPart.charCodeAt(0), text: keyPart }
    } else {
      throw new Error(
        'unsupported key ' + JSON.stringify(keyPart) +
        ' (use type for arbitrary text; supported: Enter, Tab, Escape, Backspace, Delete, Insert, ' +
        'ArrowLeft/Right/Up/Down, Home, End, PageUp, PageDown, Space, F1-F12, letters, digits)'
      )
    }
  }
  const typingModifier = (modifiers & 7) !== 0
  let text = def.text
  let key = def.key
  if (def.code.startsWith('Key')) {
    key = (modifiers & 8) !== 0 ? def.key.toUpperCase() : def.key
    text = typingModifier ? undefined : key
  } else if (/^Digit/u.test(def.code)) {
    const digit = def.code.slice(5)
    if ((modifiers & 8) !== 0) {
      key = SHIFTED_DIGITS[digit]
      text = typingModifier ? undefined : key
    } else {
      text = typingModifier ? undefined : digit
    }
  } else if (typingModifier) {
    text = undefined
  }
  return { key, code: def.code, vk: def.vk, modifiers, text }
}

function safeJson(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** Turn Runtime.evaluate/exceptionThrown details into one useful error line. */
export function describeException(details) {
  const ex = details?.exception
  let text = ex?.description
  if (text === undefined && ex && 'value' in ex) {
    text = typeof ex.value === 'string' ? ex.value : safeJson(ex.value)
  }
  if (text === undefined) text = details?.text ?? 'page exception'
  text = String(text)
  // Syntax errors carry no stack; their line/column is the useful location.
  if (details?.lineNumber != null && !/\n\s+at\s/u.test(text)) {
    text += ` (line ${details.lineNumber + 1}, column ${(details.columnNumber ?? 0) + 1})`
  }
  if (text.length > 2000) text = text.slice(0, 2000) + `…(+${text.length - 2000} chars)`
  return 'page exception: ' + text
}

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'))
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve() }, ms)
    const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')) }
    signal?.addEventListener('abort', onAbort, { once: true })
  })

// Mouse events are delivered to a page only while its tab is the active tab.
// With several conversations sharing one browser, two clicks can otherwise
// bring different tabs to the front between another click's activation and its
// dispatch. This lock covers the whole activate-measure-dispatch sequence and
// is shared with other DSH hosts through the browser profile.
const lockIdentity = (wsUrl) => {
  try {
    const url = new URL(wsUrl)
    return `${url.hostname.replace(/[^a-zA-Z0-9._-]/gu, '_')}-${url.port || '80'}`
  } catch {
    return 'unknown'
  }
}

const withInputLock = (identity, fn) =>
  withFileLock(join(stateDirectory(), 'locks', `input-${identity}.lock`), fn)

// One in-flight operation per target. Two cdp_batch/cdp_eval calls (from the
// same conversation or a deliberate allSessions call) must not interleave their
// CDP commands or navigate a tab the other one is evaluating.
export async function withTabLock(key, fn) {
  return withLocalLock(`tab:${key}`, fn)
}

export class Cdp {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.inputLock = lockIdentity(wsUrl)
    this.ws = null
    this.id = 0
    this.pending = new Map()
    this.listeners = new Map()
  }

  static async connect(wsUrl, signal) {
    const c = new Cdp(wsUrl)
    await c.open(signal)
    return c
  }

  open(signal) {
    return new Promise((resolve, reject) => {
      let ws
      try {
        ws = new WebSocket(this.wsUrl)
      } catch (err) {
        return reject(new Error(`WebSocket construction failed for ${this.wsUrl}: ${err.message}`))
      }
      this.ws = ws
      const onAbort = () => { try { ws.close() } catch { /* noop */ } reject(new DOMException('Aborted', 'AbortError')) }
      if (signal) {
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
      }
      ws.addEventListener('open', () => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      })
      ws.addEventListener('error', () => {
        signal?.removeEventListener('abort', onAbort)
        reject(new Error(`WebSocket failed to ${this.wsUrl}`))
      })
      // A closed socket must fail every in-flight request; otherwise a browser
      // that goes away mid-command leaves the caller waiting for the tool budget.
      ws.addEventListener('close', () => {
        signal?.removeEventListener('abort', onAbort)
        const err = new Error(`CDP websocket closed: ${this.wsUrl}`)
        for (const p of this.pending.values()) {
          clearTimeout(p.timer)
          p.reject(err)
        }
        this.pending.clear()
      })
      ws.addEventListener('message', (ev) => {
        let msg
        try { msg = JSON.parse(String(ev.data)) } catch { return }
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id)
          if (!p) return
          this.pending.delete(msg.id)
          clearTimeout(p.timer)
          if (msg.error) p.reject(new Error(`${msg.error.message} (code ${msg.error.code})`))
          else p.resolve(msg.result)
        } else if (msg.method) {
          for (const cb of [...(this.listeners.get(msg.method) ?? [])]) cb(msg.params)
        }
      })
    })
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.id
    this.ws.send(JSON.stringify({ id, method, params }))
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms — the page or browser stopped responding (retry, or restart the browser if it persists)`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  once(method, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const arr = this.listeners.get(method) ?? []
      // Splice on resolve too; otherwise a fired listener stays registered and
      // a later event resolves an already-settled promise.
      const cb = (params) => {
        clearTimeout(t)
        const i = arr.indexOf(cb)
        if (i >= 0) arr.splice(i, 1)
        resolve(params)
      }
      const t = setTimeout(() => {
        const i = arr.indexOf(cb)
        if (i >= 0) arr.splice(i, 1)
        reject(new Error(`timed out waiting for CDP event ${method}`))
      }, timeoutMs)
      arr.push(cb)
      this.listeners.set(method, arr)
    })
  }

  close() {
    try { this.ws?.close() } catch { /* noop */ }
  }

  async navigate(url, { settleMs = 400, waitSelector, signal } = {}) {
    await this.send('Page.enable')
    // Bound the wait: a page that never fires loadEventFired (hung renderer,
    // stalled request) must not block the caller forever. Proceed after the
    // deadline and let the caller's own checks decide.
    const loaded = this.once('Page.loadEventFired', 30000).catch(() => null)
    await this.send('Page.navigate', { url })
    await loaded
    if (waitSelector) await this.waitForSelector(waitSelector, 10000)
    if (settleMs > 0) await sleep(settleMs, signal)
  }

  /** Wait for the document to finish loading; bounded, false on timeout. */
  async awaitLoad(timeoutMs = 8000) {
    const state = await this.evaluate('document.readyState').catch(() => null)
    if (state === 'complete') return true
    await this.send('Page.enable').catch(() => {})
    return this.once('Page.loadEventFired', timeoutMs).then(() => true).catch(() => false)
  }

  /**
   * Evaluate a JS expression/statement list with DevTools-console semantics:
   * top-level await works, the last expression is the completion value, and
   * top-level let/const persist in the REPL scope.
   *
   * A promise completion is NOT awaited with Runtime.evaluate's awaitPromise:
   * that path can lose the promise to GC ("Promise was collected"), which is
   * why the promise is kept in a page-level Map and polled instead.
   */
  async evaluate(expression, { awaitPromise = true, userGesture = false, timeoutMs, replMode = true } = {}) {
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000
    const started = Date.now()
    const r = await this.send('Runtime.evaluate', {
      expression,
      replMode,
      returnByValue: false,
      awaitPromise: false,
      userGesture,
    }, budget)
    if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails))
    const remote = r.result
    if (!remote) return undefined
    if (remote.subtype === 'promise' && remote.objectId) {
      if (!awaitPromise) {
        await this.send('Runtime.releaseObject', { objectId: remote.objectId }).catch(() => {})
        return {}
      }
      const remaining = Math.max(1000, budget - (Date.now() - started))
      return this.awaitRemotePromise(remote.objectId, remaining)
    }
    return this.remoteToSerializable(remote)
  }

  /** Serialize a non-promise RemoteObject by value (or fall back to its description). */
  async remoteToSerializable(remote) {
    if (!remote) return undefined
    if (remote.type === 'undefined') return undefined
    if (remote.type !== 'object' && remote.type !== 'function') {
      if ('value' in remote) return remote.value
      return remote.unserializableValue
    }
    if ('value' in remote) return remote.value
    if (remote.type === 'function' || !remote.objectId) {
      const description = remote.description ?? null
      return typeof description === 'string' && description.length > 1000
        ? description.slice(0, 1000) + `…(+${description.length - 1000} chars)`
        : description
    }
    try {
      const r = await this.send('Runtime.callFunctionOn', {
        objectId: remote.objectId,
        functionDeclaration: 'function () { return this }',
        returnByValue: true,
        awaitPromise: false,
      }, 10000)
      if (r.exceptionDetails) throw new Error(describeException(r.exceptionDetails))
      const result = r.result
      if (!result) return undefined
      if (result.type === 'undefined') return undefined
      if ('value' in result) return result.value
      if (result.unserializableValue !== undefined) return result.unserializableValue
      return result.description ?? null
    } catch (err) {
      if (/couldn't be returned by value|Object reference chain is too long|Could not serialize/i.test(err.message)) {
        return remote.description ?? null
      }
      throw err
    } finally {
      await this.send('Runtime.releaseObject', { objectId: remote.objectId }).catch(() => {})
    }
  }

  /**
   * Keep the promise reachable in the page, attach handlers that record its
   * settled state, and poll (host timers are never throttled). Holding the
   * promise in window.__dshCdpEvals prevents the GC that produced
   * "Promise was collected".
   */
  async awaitRemotePromise(objectId, timeoutMs) {
    const key = 'dsh' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    const keyExpr = JSON.stringify(key)
    try {
      try {
        const attached = await this.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: `function (key) {
            const p = this;
            const store = window.__dshCdpEvals || (window.__dshCdpEvals = new Map());
            const rec = { status: 'pending' };
            store.set(key, { promise: p, rec });
            p.then(
              (value) => { rec.status = 'fulfilled'; rec.value = value; },
              (err) => { rec.status = 'rejected'; rec.error = (err && err.stack) || (typeof err === 'string' ? err : JSON.stringify(err)) || String(err); }
            );
            return true;
          }`,
          arguments: [{ value: key }],
          returnByValue: true,
          awaitPromise: false,
        }, 5000)
        if (attached.exceptionDetails) throw new Error(describeException(attached.exceptionDetails))
      } finally {
        await this.send('Runtime.releaseObject', { objectId }).catch(() => {})
      }
      const deadline = Date.now() + timeoutMs
      let delay = 30
      for (;;) {
        const statusResult = await this.send('Runtime.evaluate', {
          expression: `(() => { const e = window.__dshCdpEvals && window.__dshCdpEvals.get(${keyExpr}); return e ? e.rec.status : 'gone'; })()`,
          returnByValue: true,
          awaitPromise: false,
        }, Math.max(1000, Math.min(5000, deadline - Date.now())))
        if (statusResult.exceptionDetails) throw new Error(describeException(statusResult.exceptionDetails))
        const status = statusResult.result?.value
        if (status === 'fulfilled' || status === 'rejected') {
          const recResult = await this.send('Runtime.evaluate', {
            expression: `(() => { const m = window.__dshCdpEvals; const e = m && m.get(${keyExpr}); if (e) m.delete(${keyExpr}); return e ? e.rec : null; })()`,
            returnByValue: true,
            awaitPromise: false,
          }, 5000)
          if (recResult.exceptionDetails) throw new Error(describeException(recResult.exceptionDetails))
          const rec = recResult.result?.value
          if (!rec) throw new Error('the page promise result disappeared')
          if (rec.status === 'rejected') {
            let text = String(rec.error ?? 'promise rejected')
            if (text.length > 2000) text = text.slice(0, 2000) + `…(+${text.length - 2000} chars)`
            throw new Error('page exception: ' + text)
          }
          return rec.value
        }
        if (status === 'gone') {
          throw new Error('the page promise result was lost (the page navigated or its JavaScript context was destroyed)')
        }
        if (Date.now() >= deadline) {
          throw new Error(`the page promise did not settle within ${timeoutMs}ms`)
        }
        await sleep(Math.min(delay, Math.max(1, deadline - Date.now())))
        delay = Math.min(150, Math.round(delay * 1.4))
      }
    } finally {
      await this.send('Runtime.evaluate', {
        expression: `(() => { const m = window.__dshCdpEvals; if (m) m.delete(${keyExpr}); })()`,
        returnByValue: true,
        awaitPromise: false,
      }, 1000).catch(() => {})
    }
  }

  async waitForSelector(sel, timeoutMs = 10000) {
    const t0 = Date.now()
    for (;;) {
      if (await this.evaluate(`!!document.querySelector(${JSON.stringify(sel)})`)) return true
      if (Date.now() - t0 > timeoutMs) throw new Error(`selector ${sel} did not appear within ${timeoutMs}ms`)
      await sleep(150)
    }
  }

  /**
   * Input.dispatchMouseEvent is silently dropped for a tab whose
   * document.visibilityState is hidden (for example, a tab opened by cdp_open
   * in the background). Page.bringToFront switches to the target tab without
   * raising the off-screen CDP browser window. Returns true when the tab had
   * to be activated.
   */
  async ensureMouseTarget() {
    let visibility = await this.evaluate('document.visibilityState').catch(() => null)
    if (visibility === 'visible') return false
    await this.send('Page.bringToFront')
    const deadline = Date.now() + 1500
    do {
      visibility = await this.evaluate('document.visibilityState').catch(() => null)
      if (visibility === 'visible') return true
      await sleep(50)
    } while (Date.now() < deadline)
    throw new Error(
      `the target tab stayed hidden after Page.bringToFront (document.visibilityState=${JSON.stringify(visibility)}); ` +
        'mouse input was not dispatched'
    )
  }

  async elementPoint(selector) {
    const info = await this.evaluate(`(() => {
${__dshQuery.toString()}
const el = __dshQuery(${JSON.stringify(selector)});
el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
const r = el.getBoundingClientRect();
const x = r.left + r.width / 2;
const y = r.top + r.height / 2;
const top = document.elementFromPoint(x, y);
return {
  x, y, w: r.width, h: r.height,
  hit: top === el || (!!top && el.contains(top)),
  tag: el.tagName.toLowerCase(),
  text: (el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80),
  at: top ? top.tagName.toLowerCase() + (top.id ? '#' + top.id : '') : null,
};
})()`)
    if (!info || !(info.w > 0) || !(info.h > 0)) throw new Error(`element ${selector} is not visible`)
    if (!info.hit) throw new Error(`element ${selector} is covered by ${info.at ?? 'another element'}`)
    return info
  }

  async click(selector) {
    return withInputLock(this.inputLock, async () => {
      const activated = await this.ensureMouseTarget()
      const info = await this.elementPoint(selector)
      await this.dispatchClick(info.x, info.y)
      return { tag: info.tag, text: info.text, ...(activated ? { activatedTab: true } : {}) }
    })
  }

  async hover(selector) {
    return withInputLock(this.inputLock, async () => {
      const activated = await this.ensureMouseTarget()
      const info = await this.elementPoint(selector)
      await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: info.x, y: info.y })
      return { tag: info.tag, text: info.text, ...(activated ? { activatedTab: true } : {}) }
    })
  }

  async clickXY(x, y) {
    return withInputLock(this.inputLock, async () => {
      const activated = await this.ensureMouseTarget()
      await this.dispatchClick(x, y)
      return activated ? { activatedTab: true } : undefined
    })
  }

  async dispatchClick(x, y) {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
    }
  }

  async fill(selector, value) {
    return this.evaluate(`(() => {
${__dshQuery.toString()}
${__dshFill.toString()}
return __dshFill(__dshQuery(${JSON.stringify(selector)}), ${JSON.stringify(value)});
})()`)
  }

  async focus(selector) {
    return this.evaluate(`(() => {
${__dshQuery.toString()}
const el = __dshQuery(${JSON.stringify(selector)});
el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
el.focus();
return { tag: el.tagName.toLowerCase() };
})()`)
  }

  async type(text) {
    const value = String(text)
    if (value) await this.send('Input.insertText', { text: value })
    return true
  }

  async press(key) {
    const spec = parseKeySpec(key)
    const base = {
      key: spec.key,
      code: spec.code,
      windowsVirtualKeyCode: spec.vk,
      nativeVirtualKeyCode: spec.vk,
      modifiers: spec.modifiers,
    }
    await this.send(
      'Input.dispatchKeyEvent',
      spec.text !== undefined
        ? { type: 'keyDown', ...base, text: spec.text }
        : { type: 'rawKeyDown', ...base }
    )
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base })
    return true
  }

  async screenshot() {
    // Screenshots are the slowest CDP verb; a wedged renderer returns a blank
    // frame or nothing at all, so give it a bounded budget. Retry once: a slow
    // first capture (large page, recovering renderer) is common and the second
    // attempt is usually cheap.
    let lastError
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const r = await this.send('Page.captureScreenshot', { format: 'png' }, 20000)
        if (!r?.data) throw new Error('Page.captureScreenshot returned no data')
        return Buffer.from(r.data, 'base64')
      } catch (err) {
        lastError = err
      }
    }
    throw lastError
  }

  async screenshotFullPage() {
    const dims = await this.evaluate(
      `({ w: Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth ?? 0),
          h: Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0) })`
    )
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: Math.max(1, dims.w), height: Math.max(1, dims.h), deviceScaleFactor: 1, mobile: false,
    })
    try {
      return await this.screenshot()
    } finally {
      await this.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
    }
  }
}

/**
 * A minimized Chrome window stops compositing and Page.captureScreenshot
 * times out. If the target's window is minimized, restore it off-screen
 * (invisible, but renderable) before a screenshot.
 */
export async function parkWindowIfMinimized(targetId, { host, port } = {}) {
  const info = await browserInfo({ host, port })
  if (!info?.webSocketDebuggerUrl) return false
  const browser = await Cdp.connect(info.webSocketDebuggerUrl)
  try {
    const { windowId, bounds } = await browser.send('Browser.getWindowForTarget', { targetId }, 5000)
    if (bounds?.windowState !== 'minimized') return false
    await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }, 5000)
    await browser.send('Browser.setWindowBounds', { windowId, bounds: { left: -16384, top: -16384 } }, 5000)
    return true
  } catch {
    return false
  } finally {
    browser.close()
  }
}

async function operateOnTarget(target, fn, { host, port, url, settleMs = 400, waitSelector, signal, parkIfMinimized = false } = {}) {
  if (parkIfMinimized) await parkWindowIfMinimized(target.id, { host, port }).catch(() => {})
  const page = await Cdp.connect(target.webSocketDebuggerUrl, signal)
  try {
    if (url && target.url !== url) await page.navigate(url, { settleMs, waitSelector, signal })
    else if (settleMs > 0) await sleep(settleMs, signal)
    return await fn(page)
  } finally {
    page.close()
  }
}

/**
 * Run work on an already-resolved target, serialized per tab. Callers that
 * implement conversation isolation resolve their own target and call this.
 */
export async function withPageTarget(target, fn, { host = DEFAULTS.host, port = DEFAULTS.port, ...options } = {}) {
  return withTabLock(`${host}:${port}:${target.id}`, () =>
    operateOnTarget(target, fn, { host, port, ...options }))
}

export async function withPage(url, fn, { host, port, targetId, settleMs = 400, waitSelector, signal, reuseBlank = false, parkIfMinimized = false } = {}) {
  let target
  if (targetId) {
    const list = await targets({ host, port })
    target = list.find((t) => t.id === targetId)
    if (!target) throw new Error(`target ${targetId} not found (it may have closed)`)
  } else if (url) {
    target = await openTarget(url, { host, port, preferExisting: reuseBlank ? false : true })
  } else {
    const list = await targets({ host, port })
    target = list.find((t) => t.type === 'page') ?? list[0]
    if (!target) throw new Error('no open page found — open one first or pass url')
  }
  return withPageTarget(target, fn, { host, port, url, settleMs, waitSelector, signal, parkIfMinimized })
}

// ---------------------------------------------------------------------------
// Background-window timers.
//
// Chrome clamps the timers of a hidden page: ~1 s granularity right away, and
// ~1/min once the page has been hidden a few minutes. An off-screen window (the
// way start-cdp.bat parks Chrome) is hidden, and so is every non-active tab, so
// a 200 ms in-page sleep really takes a second — often a minute. start-cdp.bat
// passes the flags that switch clamping off; a browser started without them
// still needs the truth measured and a wait that is not a page timer.
// ---------------------------------------------------------------------------

/** Host timers are never throttled: waiting here costs exactly ms. */
export const hostSleep = sleep

/** Measure timer clamping here: {visibility, hidden, timerMs, clamped}. */
export async function probeTimers(page, { delayMs = 200 } = {}) {
  return page.evaluate(`(async () => {
    const start = performance.now()
    await new Promise((resolve) => setTimeout(resolve, ${delayMs}))
    const timerMs = Math.round(performance.now() - start)
    const hidden = document.hidden === true
    return { visibility: document.visibilityState, hidden, timerMs, clamped: hidden && timerMs > ${delayMs} * 1.75 }
  })()`)
}

/**
 * Install the page-level helpers used by file scripts (ctx.click / ctx.fill /
 * ctx.wait / ...). Kept in the page so buildScriptExpression can start user
 * code on line 1 and error stacks keep the script's own line numbers.
 * Idempotent per helper version.
 */
export async function installScriptHelpers(page) {
  return page.evaluate(`(() => {
    const existing = window.__dshScriptHelpers;
    if (existing && existing.version === 1) return 'present';
    ${__dshQuery.toString()}
    ${__dshFill.toString()}
    ${__dshWait.toString()}
    ${__dshWaitForSelector.toString()}
    ${__dshWaitForText.toString()}
    window.__dshScriptHelpers = {
      version: 1,
      wait: __dshWait,
      waitForSelector: __dshWaitForSelector,
      waitForText: __dshWaitForText,
      click: (selector) => { __dshQuery(selector).click(); return true; },
      fill: (selector, value) => __dshFill(__dshQuery(selector), value),
    };
    return 'installed';
  })()`)
}

/**
 * Install `window.__cdpWait(ms)`, a wait that survives hidden-page clamping:
 * worker timers ignore page visibility, MessageChannel tasks are not timers,
 * and a clamped native timer stays only as a last-resort safety net.
 * Idempotent.
 */
export async function installWaitHelper(page) {
  return page.evaluate(`(() => {
    if (typeof window.__cdpWait === 'function') return 'present'
    let worker = null
    const pending = new Map()
    let seq = 0
    const startWorker = () => {
      const src = 'onmessage=(e)=>{const d=e.data;setTimeout(()=>postMessage(d.id),d.ms)}'
      const url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }))
      const w = new Worker(url)
      w.addEventListener('message', (e) => {
        const done = pending.get(e.data)
        if (done) { pending.delete(e.data); done() }
      })
      return w
    }
    window.__cdpWait = (ms) => new Promise((resolve) => {
      const delay = Math.max(0, Number(ms) || 0)
      if (delay === 0 || !document.hidden) return setTimeout(resolve, delay)
      let settled = false
      const done = () => { if (!settled) { settled = true; resolve() } }
      setTimeout(done, delay + 4000)
      try {
        worker = worker || startWorker()
        const id = ++seq
        pending.set(id, done)
        worker.postMessage({ id, ms: delay })
      } catch (err) {
        const deadline = performance.now() + delay
        const channel = new MessageChannel()
        channel.port1.onmessage = () => {
          if (performance.now() >= deadline) done()
          else channel.port2.postMessage(0)
        }
        channel.port2.postMessage(0)
      }
    })
    return 'installed'
  })()`)
}

/**
 * Route `setTimeout` through a worker while the page is hidden, so existing app
 * code and ad-hoc probes keep their timings in an off-screen window.
 * Idempotent; `__cdpRestoreTimers()` undoes it.
 * @returns 'patched' | 'already' | 'unavailable' (workers blocked by CSP)
 */
export async function unthrottleTimers(page) {
  return page.evaluate(`(() => {
    if (window.__cdpTimersPatched) return 'already'
    const nativeSet = window.setTimeout
    const nativeClear = window.clearTimeout
    const pending = new Map()
    let seq = 2147000000
    let worker
    try {
      const src = 'onmessage=(e)=>{const d=e.data;setTimeout(()=>postMessage(d.id),d.ms)}'
      worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
    } catch (err) {
      return 'unavailable'
    }
    worker.addEventListener('message', (e) => {
      const entry = pending.get(e.data)
      if (!entry) return
      pending.delete(e.data)
      try { entry.fn.apply(window, entry.args) } catch (err) {
        if (typeof window.reportError === 'function') window.reportError(err)
        else console.error(err)
      }
    })
    window.setTimeout = function (fn, delay, ...args) {
      if (typeof fn !== 'function' || !document.hidden || !(Number(delay) > 0)) {
        return nativeSet.call(window, fn, delay, ...args)
      }
      const id = ++seq
      pending.set(id, { fn, args })
      worker.postMessage({ id, ms: Number(delay) })
      return id
    }
    window.clearTimeout = function (id) {
      if (pending.has(id)) { pending.delete(id); return undefined }
      return nativeClear.call(window, id)
    }
    window.__cdpTimersPatched = true
    window.__cdpRestoreTimers = () => {
      window.setTimeout = nativeSet
      window.clearTimeout = nativeClear
      window.__cdpTimersPatched = false
    }
    return 'patched'
  })()`)
}

// ---------------------------------------------------------------------------
// PNG decode (Chrome screenshot subset: 8-bit, color types 2 and 6, filters 0-4)
// ---------------------------------------------------------------------------
export function decodePng(buf) {
  if (buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG buffer')
  let pos = 8
  let width = 0, height = 0, bitDepth = 8, colorType = 6
  const idat = []
  for (;;) {
    if (pos + 8 > buf.length) throw new Error('truncated PNG')
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const data = buf.subarray(pos + 8, pos + 8 + len)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    pos += 12 + len
  }
  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    throw new Error(`unsupported PNG: bitDepth=${bitDepth} colorType=${colorType}`)
  }
  const raw = inflateSync(Buffer.concat(idat))
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const out = Buffer.alloc(width * height * 4)
  let prev = Buffer.alloc(stride)
  let p = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[p++]
    const line = Buffer.from(raw.subarray(p, p + stride))
    p += stride
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? line[x - bpp] : 0
      const b = prev[x]
      const c = x >= bpp ? prev[x - bpp] : 0
      let v = line[x]
      switch (filter) {
        case 1: v = (v + a) & 0xff; break
        case 2: v = (v + b) & 0xff; break
        case 3: v = (v + ((a + b) >> 1)) & 0xff; break
        case 4: {
          const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c)
          let pr = a
          if (pc >= pa && pc >= pb) pr = c
          else if (pb >= pa) pr = b
          v = (v + pr) & 0xff
          break
        }
      }
      line[x] = v
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      out[o] = line[x * bpp]
      out[o + 1] = line[x * bpp + 1]
      out[o + 2] = line[x * bpp + 2]
      out[o + 3] = colorType === 6 ? line[x * bpp + 3] : 255
    }
    prev = line
  }
  return { width, height, data: out }
}

export function parseColor(spec) {
  if (Array.isArray(spec)) {
    const [r, g, b] = spec.map(Number)
    if ([r, g, b].some((n) => !Number.isFinite(n))) throw new Error(`bad color ${JSON.stringify(spec)}`)
    return [r, g, b]
  }
  const s = String(spec).trim()
  const hex = /^#?([0-9a-f]{6}|[0-9a-f]{3})$/i.exec(s)
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map((ch) => ch + ch).join('') : hex[1]
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]
  }
  // computed styles come back as rgb()/rgba() (alpha dropped — screenshots are opaque)
  const fn = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+[\d.]+%?)?\s*\)$/i.exec(s)
  if (fn) {
    return [fn[1], fn[2], fn[3]].map((n) => Math.max(0, Math.min(255, Math.round(Number(n)))))
  }
  throw new Error(`bad color "${spec}": use #rrggbb, #rgb, rgb(r,g,b) or [r,g,b]`)
}

export const cssColor = (spec) => { const [r, g, b] = parseColor(spec); return `rgb(${r}, ${g}, ${b})` }

export function samplePixel(img, x, y) {
  const px = Math.min(img.width - 1, Math.max(0, x <= 1 ? Math.round(x * (img.width - 1)) : Math.round(x)))
  const py = Math.min(img.height - 1, Math.max(0, y <= 1 ? Math.round(y * (img.height - 1)) : Math.round(y)))
  const o = (py * img.width + px) * 4
  return [img.data[o], img.data[o + 1], img.data[o + 2]]
}

export function nearColor(a, b, tol = 16) {
  return Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol
}

// ---------------------------------------------------------------------------
// Check runner: one array of checks in, a structured pass/fail report out.
// ---------------------------------------------------------------------------
export async function runChecks(page, checks, { capture = false } = {}) {
  const results = []
  // Lazy screenshot: captured at the FIRST pixel check, so pixel asserts
  // sample the page as it looks at that point in the script (after any
  // earlier clicks), not the pre-interaction state.
  let shot = null
  const ensureShot = async () => {
    if (!shot) shot = decodePng(await page.screenshot())
    return shot
  }
  for (const raw of checks) {
    const c = { name: '', type: 'js', ...raw }
    const started = Date.now()
    try {
      if (c.click !== undefined && c.click !== null) {
        if (typeof c.click === 'string') await page.click(c.click)
        else if (c.click?.x !== undefined && c.click?.y !== undefined) await page.clickXY(c.click.x, c.click.y)
        else if (c.click?.selector) await page.click(c.click.selector)
        await sleep(c.waitMs ?? 150)
      } else if (c.waitMs) {
        await sleep(c.waitMs)
      }
      let ok = false, expected = null, actual = null, note = null
      if (c.type === 'pixel') {
        const img = await ensureShot()
        const got = samplePixel(img, c.x, c.y)
        const want = parseColor(c.color)
        ok = nearColor(got, want, c.tolerance ?? 16)
        expected = `≈${cssColor(want)}`
        actual = `rgb(${got.join(', ')})`
      } else if (c.type === 'css') {
        // A missing selector throws inside getComputedStyle(null). Report that
        // as a named failure ("no such element") instead of a page exception.
        const value = await page.evaluate(
          `(() => {
            const el = document.querySelector(${JSON.stringify(c.selector)})
            if (!el) return { missing: true, selector: ${JSON.stringify(c.selector)} }
            return { value: getComputedStyle(el)[${JSON.stringify(c.property)}] }
          })()`
        )
        if (value?.missing) {
          note = `no element matches ${c.selector}`
          expected = 'element exists'
          ok = false
        } else {
          actual = value?.value == null ? null : String(value.value)
          if (actual === null) note = `property ${c.property} resolved to null`
          if ('equals' in c) { expected = String(c.equals); ok = actual === expected }
          else if (c.matches !== undefined) { expected = `matches /${c.matches}/`; ok = new RegExp(c.matches).test(actual ?? '') }
          else if (c.contains !== undefined) { expected = `contains "${c.contains}"`; ok = (actual ?? '').includes(c.contains) }
          else { expected = 'exists (style truthy)'; ok = !!actual }
        }
      } else if (c.type === 'dom') {
        actual = await page.evaluate(`(() => {
          const els = [...document.querySelectorAll(${JSON.stringify(c.selector)})]
          if (!els.length) return null
          return ${c.text !== undefined
            ? `(els.find((el) => (el.textContent || '').includes(${JSON.stringify(c.text)})) || els[0]).textContent.trim()`
            : 'true'}
        })()`)
        if (c.absent) {
          expected = 'selector matches nothing'
          ok = actual === null
        } else if (c.text !== undefined) {
          expected = `some match contains "${c.text}"`
          ok = actual !== null && actual.includes(c.text)
        } else {
          expected = 'selector matches'
          ok = actual !== null
        }
      } else {
        actual = await page.evaluate(c.expression)
        // `text` on a js check means "the value renders as text containing this".
        if (c.text !== undefined) {
          const shown = actual === null || actual === undefined ? '' : (typeof actual === 'string' ? actual : JSON.stringify(actual))
          expected = `contains "${c.text}"`
          ok = shown.includes(c.text)
          actual = shown
        } else if ('equals' in c) {
          ok = JSON.stringify(actual) === JSON.stringify(c.equals)
          expected = JSON.stringify(c.equals)
        } else {
          ok = !!actual
          expected = 'truthy'
        }
      }
      results.push({ name: c.name, type: c.type, ok, expected, actual: fmt(actual), note, ms: Date.now() - started })
    } catch (err) {
      results.push({ name: c.name, type: c.type, ok: false, expected: null, actual: null, note: null, error: err.message, ms: Date.now() - started })
    }
  }
  return { results, shotBuf: capture && shot ? await page.screenshot() : null }
}

const fmt = (v) => {
  if (v === null || v === undefined) return null
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s.length > 240 ? s.slice(0, 240) + '…' : s
}

export async function savePng(buf, savePath) {
  const p = savePath ?? join(tmpdir(), `dsh-cdp-shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`)
  await mkdir(dirname(p), { recursive: true })
  await writeFile(p, buf)
  const img = decodePng(buf)
  return { path: p, width: img.width, height: img.height, bytes: buf.length }
}
