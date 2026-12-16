// DeepSeek Harness plugin: drive each conversation's own Chrome/Edge over CDP.
//
// Browser I/O is plain HTTP + WebSocket, so the tools work in a confined
// sandbox. Each conversation gets an on-demand browser launched through
// start-cdp.bat (or reconnects to the one it already launched) with its own
// profile, debug port and marker tab.
import { writeFile, mkdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  browserInfo, buildScriptExpression, closeTarget, hostSleep, installScriptHelpers, installWaitHelper, probeTimers,
  resolvePort, runChecks, savePng, setLaunchHint, targets, unthrottleTimers, withPageTarget,
} from './cdp.js'
import { runBatch } from './batch.js'
import { boundValue } from './bounds.js'
import { createBrowserTitleSync } from './browser-title.js'
import { isDshAuthText, mintBrowserCookie, readBrowserSessionSecret } from './auth.js'
import { registerControlHttp, startBrowser, waitForBrowser } from './control.js'
import { installErrorLogging } from './error-log.js'
import { OwnershipStore, ownersFilePathFor } from './ownership.js'
import { readSessionBrowserPort, verifySessionBrowser } from './session-browser.js'
import { SessionTabs, conversationIdOf } from './session-tabs.js'

export const name = 'dsh-conversation-browser'
export const inject = ['tools']

// Every tool call carries the calling Agent (conversation). Each conversation
// now has its own browser; ownership state is still kept per browser port.
const tabScopes = new Map()

function tabsFor(host, port) {
  const key = `${host}:${port}`
  let scope = tabScopes.get(key)
  if (!scope) {
    scope = new SessionTabs({
      store: new OwnershipStore({ file: ownersFilePathFor(host, port) }),
    })
    tabScopes.set(key, scope)
  }
  return scope
}

const sessionIdOf = conversationIdOf

// One line shared by the tools that can act on an existing tab.
const TAB =
  'Tabs are scoped to this conversation. Omit targetId/url to use your most recently used own tab ' +
  '(run cdp_open first if none); an explicit targetId adopts an unowned tab. ' +
  'Pass allSessions:true only to touch another conversation\'s tabs.'

const ALL_SESSIONS = {
  type: 'boolean',
  description: 'Also allow tabs owned by other conversations. Default false: normal calls stay inside your own tabs.',
}

const targetScope = (target) => ({
  id: target.id,
  type: target.type,
  title: target.title,
  url: target.url,
  webSocketDebuggerUrl: target.webSocketDebuggerUrl,
  owner: target.owner,
})

const resolveToolTarget = (args, exec, hp) =>
  tabsFor(hp.host, hp.port).resolve({
    ...hp,
    sessionId: sessionIdOf(exec),
    targetId: args.targetId,
    url: args.url ?? null,
    allSessions: args.allSessions === true,
    preferExisting: true,
    create: Boolean(args.url),
  })

const THROTTLE_HINT =
  'this tab is hidden (background tab or off-screen window) and its Chrome clamps page timers, ' +
  'so sleeps inside cdp_eval run late: pass waitMs or await window.__cdpWait(ms). ' +
  'Run start-cdp.bat to relaunch the browser without the clamp.'

/** Title + first part of a page's visible text — enough to spot a DSH login page. */
const pageText = (page) =>
  page.evaluate(`(document.title || '') + ' | ' + (document.body ? document.body.innerText.slice(0, 600) : '')`).catch(() => '')

/**
 * A tab opened on a fresh dsh web port lands on its login page until a
 * browser-session cookie exists. DSH 0.3.0 removed the
 * ctx.connection.authenticatedUrl() helper and changed the login page, so mint
 * the cookie from the local browser-session grant and inject it over CDP.
 */
async function loginIfNeeded(page, url) {
  const before = await pageText(page)
  if (typeof before !== 'string' || !isDshAuthText(before)) return null
  let base
  try {
    base = new URL(url)
  } catch (err) {
    return { healed: false, reason: err?.message ?? String(err) }
  }
  let cookie
  try {
    cookie = mintBrowserCookie(readBrowserSessionSecret(), base.host)
  } catch (err) {
    return { healed: false, reason: err?.message ?? String(err) }
  }
  try {
    await page.send('Network.enable')
    const set = await page.send('Network.setCookie', {
      name: cookie.name,
      value: cookie.value,
      url: `${base.protocol}//${base.host}/`,
      path: '/',
      httpOnly: true,
      sameSite: 'Strict',
      expires: Math.floor(cookie.expiresAt / 1000),
    })
    if (set?.success === false) {
      return { healed: false, reason: 'the browser rejected the DSH browser-session cookie' }
    }
    await page.navigate(url, { settleMs: 400 })
    if (isDshAuthText(await pageText(page))) {
      await page.navigate(url, { settleMs: 500 })
      if (isDshAuthText(await pageText(page))) {
        return {
          healed: false,
          reason: 'the DSH login page stayed up after injecting the browser-session cookie (another DSH process or account may own that port)',
        }
      }
    }
    return { healed: true }
  } catch (err) {
    return { healed: false, reason: err?.message ?? String(err) }
  }
}

// Tool descriptions are the plugin's whole documentation for a fresh session,
// so they say what the tool is for, how to choose a tab, and how to start the
// conversation browser (in `hint`) — without repeating a launch essay on every
// tool.
function makeTools(hint, getLauncher, titleSync) {
  // -- cdp_status -----------------------------------------------------------
  const cdpStatus = {
    name: 'cdp_status',
    description:
      'START HERE for any browser or GUI task (see, click, screenshot, or verify a page). ' +
      'Lists the pages and version of this conversation\'s own Chrome/Edge CDP browser (default 127.0.0.1; start it with cdp_start) and returns target ids for the other cdp_* tools. ' +
      'ready:true means the conversation browser is running even if targets is empty (only the internal marker tab is open; call cdp_open to create a page). ' +
      'Tabs owned by this conversation and unowned tabs are listed; tabs owned by other conversations are hidden and counted in hiddenForeign unless allSessions:true. ' +
      'duplicates lists urls that have more than one visible tab — collapse your own duplicates with cdp_close before testing, otherwise cdp_open/cdp_eval(url) may land in a stale one. ' +
      'Starts nothing. If targets are returned, the browser is ready — proceed without asking the user. ' +
      'The browser may be off-screen: reads, clicks, and screenshots work without bringing it to the foreground.\n' +
      hint,
    parameters: {
      type: 'object',
      properties: {
        host: { type: 'string', description: 'CDP host. Default 127.0.0.1' },
        port: { type: 'number', description: "Explicit CDP port. Default: this conversation's dedicated browser port." },
        allSessions: { ...ALL_SESSIONS, description: 'Also list tabs owned by other conversations (hidden by default).' },
      },
    },
    timeoutMs: 15000,
    isConcurrencySafe: () => true,
    presentCall: (args) => present('cdp_status', args),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      const hp = await hostPort(args, exec)
      const [scoped, info] = await Promise.all([
        tabsFor(hp.host, hp.port).visible({
          ...hp, sessionId: sessionIdOf(exec), allSessions: args.allSessions === true,
        }),
        browserInfo(hp),
      ])
      const list = scoped.all
      // One representative tab, because a hidden tab's timer clamp is what
      // makes an agent's waits crawl; measuring costs one 200 ms timer. Prefer a
      // real web page: chrome:// targets say nothing about the app under test.
      const pages = scoped.targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      const first = pages.find((t) => /^https?:/u.test(t.url ?? '')) ?? pages[0] ?? null
      const timers = first
        ? await withPageTarget(first, (page) => probeTimers(page), { ...hp, settleMs: 0 }).catch(() => null)
        : null
      return {
        ready: true,
        browser: info?.Browser ?? null,
        count: list.length,
        visible: scoped.targets.length,
        hiddenForeign: list.length - scoped.targets.length,
        duplicates: duplicatesByUrl(scoped.targets),
        timers,
        ...(timers?.clamped ? { hint: THROTTLE_HINT } : {}),
        targets: scoped.targets.map(targetScope),
      }
    },
  }

  // -- cdp_open -------------------------------------------------------------
  const cdpOpen = {
    name: 'cdp_open',
    description:
      'Open a URL in this conversation\'s CDP browser and return {id, url, webSocketDebuggerUrl, owner}. ' +
      'Reuses a tab owned by this conversation that already shows the URL; otherwise creates a new tab in the background, so the browser window is not raised. ' +
      'A tab owned by another conversation is never reused unless allSessions:true. ' +
      'Logs a DSH login tab in by injecting the local browser-session cookie (result: auth) and leaves every other page alone. ' +
      'The other cdp_* tools can take a url/targetId directly. ' +
      'Visit a one-time login/token URL here once, then drive that tab. ' +
      'Re-opening the url a tab already shows reloads it and waits for load: prefer this over location.reload() inside cdp_eval, which kills the evaluation with -32000. ' +
      'reload:true falls back to opening the URL when no tab matches (the result then includes opened:true, reloaded:false).',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open, e.g. http://localhost:5190/' },
        host: { type: 'string', description: 'CDP host. Default 127.0.0.1' },
        port: { type: 'number', description: "Explicit CDP port. Default: this conversation's dedicated browser port." },
        preferExisting: { type: 'boolean', description: 'Reuse a tab owned by this conversation that already shows this url. Default true' },
        reload: { type: 'boolean', description: 'Reload the tab that shows this url (same target id, load awaited). If no tab matches, open the URL instead and return opened:true, reloaded:false. Default false' },
        allSessions: ALL_SESSIONS,
      },
      required: ['url'],
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => true,
    presentCall: (args) => present('cdp_open', args, args?.url),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      const hp = await hostPort(args, exec)
      const sessionId = sessionIdOf(exec)
      const allSessions = args.allSessions === true
      const scope = tabsFor(hp.host, hp.port)
      let openedInsteadOfReloaded = false
      if (args.reload) {
        const existing = await scope.resolve({
          ...hp, sessionId, url: args.url, allSessions,
          preferExisting: true, create: false,
        })
        if (existing) {
          await withPageTarget(
            existing,
            (page) => page.navigate(args.url, { settleMs: 0, signal: exec?.signal }),
            { ...hp, settleMs: 0, signal: exec?.signal }
          )
          const after = (await targets(hp)).find((t) => t.id === existing.id) ?? existing
          return { ...targetScope(after), owner: existing.owner, reloaded: true }
        }
        openedInsteadOfReloaded = true
      }
      const t = await scope.resolve({
        ...hp, sessionId, url: args.url, allSessions,
        preferExisting: args.preferExisting ?? true, create: true,
      })
      // Log in only when the tab really shows dsh web's 401 page; every other
      // URL costs one text read and is left exactly as it is. The tab is
      // addressed by id on purpose: a reused tab may be a prefix match, and
      // cdp_open must never navigate a page the caller did not ask to reload.
      const auth = await withPageTarget(
        t,
        async (page) => {
          await page.awaitLoad(6000)
          return loginIfNeeded(page, args.url)
        },
        { ...hp, settleMs: 0, signal: exec?.signal }
      ).catch(() => null)
      return {
        ...targetScope(t),
        ...(auth ? { auth } : {}),
        ...(openedInsteadOfReloaded ? { opened: true, reloaded: false } : {}),
      }
    },
  }

  // -- cdp_batch ------------------------------------------------------------
  const cdpBatch = {
    name: 'cdp_batch',
    description:
      'Run several ordered browser steps in ONE tool call against one tab, sharing one CDP connection. Use this instead of repeated single-step cdp_* calls when the steps target the same tab; for code that will be rerun, save a JS file and reference it from an eval step. ' +
      'A failing step stops the batch by default and returns {ok:false, failedAt, error, results} with the earlier results (it is reported in the result, not thrown). Set stopOnError:false to keep running. ' +
      'Large eval/read/snapshot values are clipped, with the full value saved to a file path. ' +
      'Mouse steps (click/clickAt/hover) bring a background target tab to the front first so Chrome delivers the input; the step result includes activatedTab:true. ' +
      'Keyboard steps type/press do not switch tabs and target the currently focused element; pass selector to focus a top-level element first when focus may be inside an iframe. ' +
      TAB,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Tab URL. Opens or reuses a tab for it.' },
        targetId: { type: 'string', description: 'Exact target id from cdp_status; wins over url.' },
        settleMs: { type: 'number', description: 'Extra wait after the initial page load. Default 0' },
        stopOnError: { type: 'boolean', description: 'Stop at the first failing step and return earlier results. Default true' },
        maxChars: { type: 'number', description: 'Clip each value above this many characters and save the full value to a file. 0 = no clipping. Default 8000' },
        steps: {
          type: 'array',
          description:
            'Ordered operations. Each field description names the ops that read it; eval needs expression or file, waitFor needs selector, text, or expression. name, waitMs, and maxChars apply to any step.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['eval', 'click', 'fill', 'type', 'press', 'hover', 'clickAt', 'goto', 'reload', 'wait', 'waitFor', 'read', 'snapshot', 'assert', 'shot'], description: 'Operation to run: eval JS, click, fill, type, press a key, hover, clickAt, goto, reload, wait, waitFor, read page text, snapshot accessibility tree, assert checks, shot screenshot.' },
              name: { type: 'string', description: 'Optional label reported when this step fails.' },
              expression: { type: 'string', description: 'eval/waitFor: JS expression/statements; eval allows top-level await and returns its last expression.' },
              file: { type: 'string', description: 'eval: absolute path to a JS file; async function body with top-level await/return and ctx helpers.' },
              args: { type: 'object', description: 'eval: object passed to a file script as ctx.args.' },
              awaitPromise: { type: 'boolean', description: 'eval: await a promise result. Default true.' },
              selector: { type: 'string', description: 'click/fill/hover selector; type/press focus target; read scope; waitFor: wait for the element to exist.' },
              value: { description: 'fill: value for the input/select/checkbox.' },
              text: { type: 'string', description: 'type: text to insert; waitFor: text to wait for on the page.' },
              key: { type: 'string', description: 'press: key such as Enter, Tab, Escape, ArrowDown, or Control+A.' },
              x: { type: 'number', description: 'clickAt x in CSS pixels.' },
              y: { type: 'number', description: 'clickAt y in CSS pixels.' },
              url: { type: 'string', description: 'goto URL.' },
              ms: { type: 'number', description: 'wait: milliseconds.' },
              timeoutMs: { type: 'number', description: 'eval/waitFor: deadline in ms.' },
              checks: { type: 'array', items: { type: 'object' }, description: 'assert: checks as in cdp_assert.' },
              savePath: { type: 'string', description: 'shot: absolute PNG path.' },
              fullPage: { type: 'boolean', description: 'shot: capture the full scrollable page.' },
              maxChars: { type: 'number', description: 'Clip this step value; 0 = no clipping.' },
              waitMs: { type: 'number', description: 'Host-side wait after this step, in ms.' },
            },
          },
        },
        host: { type: 'string', description: 'CDP host. Default 127.0.0.1' },
        port: { type: 'number', description: "Explicit CDP port. Default: this conversation's dedicated browser port." },
        allSessions: ALL_SESSIONS,
      },
      required: ['steps'],
    },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    presentCall: (args) => present('cdp_batch', { url: args?.url ?? null, ops: (args?.steps ?? []).map((s) => s?.op) }, args?.url),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      if (!Array.isArray(args.steps) || args.steps.length === 0) {
        throw new Error('cdp_batch needs a non-empty steps array')
      }
      const hp = await hostPort(args, exec)
      const target = await resolveToolTarget(args, exec, hp)
      return withPageTarget(
        target,
        (page) => runBatch(page, args.steps, {
          maxChars: args.maxChars,
          stopOnError: args.stopOnError !== false,
          signal: exec?.signal,
        }),
        {
          ...hp,
          url: args.url ?? null,
          settleMs: args.settleMs ?? 0,
          signal: exec?.signal,
          parkIfMinimized: true,
        }
      )
    },
  }

  // -- cdp_eval -------------------------------------------------------------
  const cdpEval = {
    name: 'cdp_eval',
    description:
      'Evaluate JavaScript in a CDP page with DevTools-console semantics: top-level await and statements work, the last expression is the value, and top-level const/let persist. Promises are awaited. Returns {value,type}. ' +
      'Pass file to run a saved JS file instead of resending code. Large values are clipped and the full value is saved to a file path (maxChars:0 disables clipping). Use cdp_batch when one turn needs several operations. ' +
      'The page must NOT navigate or reload during the evaluation: location.reload(), a dev-server full reload, a redirect, or the tab closing destroys the JS context (-32000); refresh with cdp_open reload:true instead. ' +
      'A hidden tab can clamp page timers: pass waitMs for a host-side wait or await window.__cdpWait(ms). ' +
      TAB,
    parameters: {
      type: 'object',
      properties: {
        expression: { type: 'string', description: 'JavaScript to evaluate (console semantics; top-level await allowed). Omit when using file.' },
        file: { type: 'string', description: 'Absolute path to a JS file to run instead of expression. Runs as an async function body: top-level await/return allowed; ctx = {args, wait(ms), waitForSelector(sel, ms?), waitForText(text, ms?), click(sel), fill(sel, value)}.' },
        args: { type: 'object', description: 'Values passed to a file script as ctx.args.' },
        url: { type: 'string', description: 'Tab URL. Opens or reuses a tab for it.' },
        targetId: { type: 'string', description: 'Exact target id from cdp_status; wins over url.' },
        awaitPromise: { type: 'boolean', description: 'Await a promise result. Default true. File scripts are always awaited.' },
        maxChars: { type: 'number', description: 'Clip the value above this many characters and save the full value to a file. 0 = no clipping. Default 8000' },
        timeoutMs: { type: 'number', description: 'Deadline for the page result. Default 15000' },
        waitMs: { type: 'number', description: 'Wait this long before evaluating, host-side. Host timers are never throttled, so prefer this over sleeping inside the expression.' },
        unthrottleTimers: { type: 'boolean', description: 'Patch this page so setTimeout stays accurate while it is hidden (worker-timed; __cdpRestoreTimers() undoes it). Default false' },
        host: { type: 'string', description: 'CDP host. Default 127.0.0.1' },
        port: { type: 'number', description: "Explicit CDP port. Default: this conversation's dedicated browser port." },
        allSessions: ALL_SESSIONS,
      },
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    presentCall: (args) => present('cdp_eval', { ...args, expression: String(args?.expression ?? args?.file ?? '').slice(0, 120) }, args?.url),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      const expression = typeof args.expression === 'string' ? args.expression : undefined
      const file = typeof args.file === 'string' && args.file.trim() ? args.file.trim() : undefined
      if (expression && file) throw new Error('cdp_eval takes either expression or file, not both')
      if (!expression && !file) throw new Error('cdp_eval needs expression or file')
      const timeoutMs = Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > 0 ? Number(args.timeoutMs) : 15000
      const maxChars = args.maxChars === undefined ? 8000 : Number(args.maxChars)
      const hp = await hostPort(args, exec)
      const target = await resolveToolTarget(args, exec, hp)
      const value = await withPageTarget(
        target,
        async (page) => {
          if (args.waitMs > 0) await hostSleep(args.waitMs, exec?.signal)
          if (args.unthrottleTimers) await unthrottleTimers(page).catch(() => null)
          if (file) {
            const path = resolve(file)
            let code
            try {
              code = await readFile(path, 'utf8')
            } catch (err) {
              throw new Error(`cannot read script ${path}: ${err.message}`)
            }
            await installWaitHelper(page).catch(() => null)
            await installScriptHelpers(page).catch(() => null)
            const scriptArgs = args.args && typeof args.args === 'object' && !Array.isArray(args.args) ? args.args : {}
            return page.evaluate(
              buildScriptExpression(code, scriptArgs, { filename: path }),
              { awaitPromise: true, timeoutMs }
            )
          }
          // Installing the helper costs a round trip, so do it only for the
          // expressions that ask for it.
          if (/\b__cdpWait\b/u.test(expression)) await installWaitHelper(page).catch(() => null)
          return page.evaluate(expression, { awaitPromise: args.awaitPromise !== false, timeoutMs })
        },
        { ...hp, url: args.url ?? null, settleMs: 0, signal: exec?.signal }
      )
      const bounded = await boundValue(value, maxChars, { prefix: 'dsh-cdp-eval' })
      return {
        value: bounded.value,
        type: bounded.value === null ? 'null' : typeof bounded.value,
        ...(bounded.truncated ? { truncated: bounded.truncated, ...(bounded.full ? { full: bounded.full } : {}) } : {}),
      }
    },
  }

  // -- cdp_shot -------------------------------------------------------------
  const cdpShot = {
    name: 'cdp_shot',
    description:
      'Save a PNG screenshot of a CDP page (navigates first when url is given, waits for load + settleMs + optional waitSelector) and return {path, width, height, bytes}. ' +
      'Works while the browser window stays off-screen. ' +
      'Open the path with an image tool when the image must be seen; for pass/fail use cdp_assert, not eyeballing. ' +
      TAB,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Tab URL. Opens or reuses a tab for it.' },
        targetId: { type: 'string', description: 'Exact target id from cdp_status; wins over url.' },
        savePath: { type: 'string', description: 'Absolute PNG path. Default <tmp>/dsh-cdp-shot-<ts>.png' },
        settleMs: { type: 'number', description: 'Extra settle time after load. Default 400' },
        waitSelector: { type: 'string', description: 'CSS selector to wait for after load. Optional.' },
        fullPage: { type: 'boolean', description: 'Capture the full scrollable page. Default false' },
        host: { type: 'string', description: 'CDP host. Default 127.0.0.1' },
        port: { type: 'number', description: "Explicit CDP port. Default: this conversation's dedicated browser port." },
        allSessions: ALL_SESSIONS,
      },
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    presentCall: (args) => present('cdp_shot', { ...args, savePath: args?.savePath ?? null }, args?.url),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      const hp = await hostPort(args, exec)
      const target = await resolveToolTarget(args, exec, hp)
      const png = await withPageTarget(
        target,
        (page) => (args.fullPage ? page.screenshotFullPage() : page.screenshot()),
        {
          ...hp,
          url: args.url ?? null,
          settleMs: args.settleMs ?? 400,
          waitSelector: args.waitSelector,
          signal: exec?.signal,
          parkIfMinimized: true,
        }
      )
      return savePng(png, args.savePath)
    },
  }

  // -- cdp_assert -----------------------------------------------------------
  const cdpAssert = {
    name: 'cdp_assert',
    description:
      'Run deterministic checks on a CDP page and return {passed, failed, total, results, screenshotPath?, reportPath?}. ' +
      'Each result is {name, type, ok, expected, actual, note?, error?, ms}; a check is {name, type, click?, waitMs?}:\n' +
      '- pixel {x, y, color, tolerance?}: sample the screenshot; x,y 0..1 = relative, >=1 = screenshot px; tolerance default 16.\n' +
      '- css {selector, property, equals?|matches?|contains?}: computed style of the first match; a missing selector fails with a note.\n' +
      '- dom {selector, text?, absent?}: text = substring; absent:true = selector must match nothing.\n' +
      '- js {expression, equals?|text?}: equals = deep equal, text = substring, neither = truthy.\n' +
      'click ("selector" | {selector} | {x,y}) runs before its check; waitMs defaults to 150 after a click. ' +
      'Pixel checks share one screenshot taken at the first pixel check. ' +
      TAB,
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Tab URL. Opens or reuses a tab for it.' },
        targetId: { type: 'string', description: 'Exact target id from cdp_status; wins over url.' },
        checks: {
          type: 'array',
          items: { type: 'object' },
          description: 'The check list (see tool description for check shapes).',
        },
        settleMs: { type: 'number', description: 'Extra settle time after load. Default 300' },
        shot: { type: 'boolean', description: 'Also save the evidence screenshot (next to reportPath, else tmp). Default false' },
        reportPath: { type: 'string', description: 'Absolute path to write results.json. Optional.' },
        host: { type: 'string', description: 'CDP host. Default 127.0.0.1' },
        port: { type: 'number', description: "Explicit CDP port. Default: this conversation's dedicated browser port." },
        allSessions: ALL_SESSIONS,
      },
      required: ['checks'],
    },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    presentCall: (args) =>
      present('cdp_assert', { url: args?.url ?? null, checks: args?.checks?.length ?? 0 }, args?.url),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      if (!Array.isArray(args.checks) || args.checks.length === 0) {
        throw new Error('cdp_assert needs a non-empty checks array')
      }
      const hp = await hostPort(args, exec)
      const target = await resolveToolTarget(args, exec, hp)
      const { results, shotBuf } = await withPageTarget(
        target,
        (page) => runChecks(page, args.checks, { capture: true }),
        {
          ...hp,
          url: args.url ?? null,
          settleMs: args.settleMs ?? 300,
          signal: exec?.signal,
          parkIfMinimized: true,
        }
      )
      const report = {
        passed: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        total: results.length,
        screenshotPath: null,
        reportPath: args.reportPath ?? null,
        results,
      }
      if (shotBuf && (args.shot || args.reportPath)) {
        const base = args.reportPath
          ? args.reportPath.replace(/\.json$/i, '')
          : join(tmpdir(), `dsh-cdp-assert-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`)
        const shotPath = `${base}.png`
        const info = await savePng(shotBuf, shotPath)
        report.screenshotPath = info.path
      }
      if (args.reportPath) {
        await mkdir(dirname(args.reportPath), { recursive: true })
        await writeFile(args.reportPath, JSON.stringify(report, null, 2))
      }
      return report
    },
  }

  // -- cdp_close ------------------------------------------------------------
  const cdpClose = {
    name: 'cdp_close',
    description:
      'Close page tabs in the CDP browser. Pass url (substring, case-insensitive) to close matching tabs owned by this conversation, or targetId for exactly one (an unowned targetId can be closed); keep: N leaves the last N matches open (keep:1 collapses duplicates). ' +
      'With allSessions:true a url search may also close tabs owned by other conversations. ' +
      'dryRun reports what would close. Use it before a test round so cdp_open/cdp_eval cannot land in a stale tab. ' +
      'When the dev server is stopped its tabs are dead pages and closing them is safe.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Substring match on the tab url, e.g. localhost:5173' },
        targetId: { type: 'string', description: 'Exact target id from cdp_status; closes just that tab' },
        keep: { type: 'number', description: 'With url: keep the last N matching tabs open. Default 0' },
        dryRun: { type: 'boolean', description: 'Report what would close without closing. Default false' },
        host: { type: 'string', description: 'CDP host. Default 127.0.0.1' },
        port: { type: 'number', description: "Explicit CDP port. Default: this conversation's dedicated browser port." },
        allSessions: ALL_SESSIONS,
      },
    },
    timeoutMs: 20000,
    isConcurrencySafe: () => true,
    presentCall: (args) => present('cdp_close', {
      url: args?.url ?? null, targetId: args?.targetId ?? null, keep: args?.keep ?? 0,
      ...(args?.allSessions ? { allSessions: true } : {}),
    }),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      if (!args.url && !args.targetId) throw new Error('cdp_close needs a url or a targetId')
      const hp = await hostPort(args, exec)
      const scope = tabsFor(hp.host, hp.port)
      const candidates = await scope.closeCandidates({
        ...hp,
        sessionId: sessionIdOf(exec),
        targetId: args.targetId,
        url: args.url,
        allSessions: args.allSessions === true,
      })
      const keep = Math.max(0, args.keep ?? 0)
      const victims = args.targetId || keep === 0
        ? candidates
        : candidates.slice(0, Math.max(0, candidates.length - keep))
      if (!victims.length) return { closed: [], failed: [], kept: args.keep ?? 0, note: 'nothing matched' }
      if (args.dryRun) {
        return { dryRun: true, wouldClose: victims.map((t) => ({ id: t.id, url: t.url })), kept: args.keep ?? 0 }
      }
      const closed = []
      const failed = []
      for (const t of victims) {
        if (await closeTarget(t.id, hp)) closed.push({ id: t.id, url: t.url })
        else failed.push({ id: t.id, url: t.url })
      }
      const closedIds = closed.map((item) => item.id)
      let ownershipWarning
      if (closedIds.length) {
        scope.forget(closedIds)
        try {
          await scope.store.release(closedIds)
        } catch (err) {
          ownershipWarning = err?.message ?? String(err)
        }
      }
      return {
        closed,
        failed,
        kept: args.keep ?? 0,
        count: closed.length,
        ...(ownershipWarning ? { ownershipWarning } : {}),
      }
    },
  }
  // -- cdp_start ------------------------------------------------------------
  const cdpStart = {
    name: 'cdp_start',
    description:
      'Start THIS conversation\'s dedicated CDP browser through the configured start-cdp.bat when it is not running, then wait (bounded) until it answers. ' +
      'Each conversation gets its own Chrome profile and debug port; the launcher skips every existing browser, starts Chrome off-screen with the anti-throttle flags, and opens a marker tab (no DSH GUI). ' +
      'The user can start it the same way from the CDP button in the Web composer toolbar. ' +
      'Returns {running, port, browser, started, starting?}.',
    parameters: { type: 'object', properties: {} },
    timeoutMs: 40000,
    isConcurrencySafe: () => true,
    presentCall: (args) => present('cdp_start', args),
    output: { schema: { type: 'object' }, render: renderText },
    async execute(args, exec) {
      const sessionId = sessionIdOf(exec)
      const title = typeof titleSync?.read === 'function' ? await titleSync.read(sessionId) : null
      const launched = await startBrowser(getLauncher(), { sessionId, title })
      if (launched.error) throw new Error(launched.error)
      if (launched.running) {
        if (typeof titleSync?.sync === 'function') await titleSync.sync(sessionId)
        return { running: true, port: launched.port, browser: launched.browser ?? null, started: false }
      }
      const status = await waitForBrowser({ sessionId, timeoutMs: 25000 })
      if (status.running && typeof titleSync?.sync === 'function') {
        // Read the title again: it may have been generated or renamed while
        // the browser was starting.
        await titleSync.sync(sessionId)
      }
      return status.running
        ? { running: true, port: status.port, browser: status.browser ?? null, started: true }
        : {
            running: false,
            port: status.port ?? null,
            started: true,
            ...(status.starting ? { starting: true } : {}),
            ...(status.error ? { error: status.error } : {}),
            note: status.starting
              ? 'start-cdp.bat is still starting this conversation\'s browser; call cdp_status again in a moment'
              : 'the browser did not become ready; click the CDP button or call cdp_start again to retry',
          }
    },
  }
  return [cdpStatus, cdpOpen, cdpBatch, cdpEval, cdpShot, cdpAssert, cdpClose, cdpStart]
}

// Compact JSON on purpose: every pretty-printed indent is paid for again in
// every later request that carries this result.
const compact = (value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? String(value))
const renderText = (_args, value) => [{ type: 'text', text: compact(value) }]
const present = (title, args, url) => ({
  card: 'generic',
  title,
  kind: 'read',
  rawInput: args,
  ...(typeof url === 'string' && url ? { locations: [{ url }] } : {}),
})
const noSessionBrowserMessage =
  'No dedicated CDP browser is running for this conversation. Call cdp_start ' +
  '(or click the CDP button in the composer toolbar) to launch it.'

const staleSessionBrowserMessage = (host, port) =>
  `The CDP endpoint on ${host}:${port} is not this conversation's browser ` +
  `(its dedicated marker tab is missing). Call cdp_start or click the CDP button to restart it.`

/**
 * Resolve the browser for a tool call. An explicit host/port wins; otherwise a
 * conversation uses its own browser and verifies the marker before connecting.
 */
async function hostPort(args, exec) {
  const host = args?.host ?? '127.0.0.1'
  const explicitPort = Number(args?.port)
  if (Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort < 65536) {
    return { host, port: explicitPort }
  }
  const sessionId = sessionIdOf(exec)
  if (!sessionId) return { host, port: resolvePort() }
  const port = readSessionBrowserPort(sessionId)
  if (!port) throw new Error(noSessionBrowserMessage)
  if (!(await verifySessionBrowser(sessionId, { host, port }))) {
    throw new Error(staleSessionBrowserMessage(host, port))
  }
  return { host, port }
}

// Tabs that share a url make cdp_open/cdp_eval-with-url pick an arbitrary one;
// surface them so the model can collapse to one tab before testing.
const duplicatesByUrl = (list) => {
  const by = new Map()
  for (const t of list) {
    if (t.type !== 'page' || !t.url) continue
    by.set(t.url, [...(by.get(t.url) ?? []), t.id])
  }
  return [...by.entries()].filter(([, ids]) => ids.length > 1).map(([url, ids]) => ({ url, count: ids.length, ids }))
}

const resolveLauncher = (config) => {
  const fromConfig = config && typeof config === 'object' ? config.launcher : undefined
  if (typeof fromConfig === 'string' && fromConfig.trim()) return fromConfig.trim()
  if (process.env.DSH_CDP_LAUNCHER) return process.env.DSH_CDP_LAUNCHER
  // The launcher ships beside the plugin; use it when no path is configured.
  try {
    return fileURLToPath(new URL('../start-cdp.bat', import.meta.url))
  } catch {
    return undefined
  }
}

export function apply(ctx, config = {}) {
  if (!ctx?.tools?.register) {
    throw new Error('[dsh-conversation-browser] ctx.tools.register is missing — the plugin needs the "tools" scope')
  }
  // Build the descriptions once. The launcher path is resolved at call time
  // instead of being embedded in the schema, so moving the plugin folder cannot
  // leave a stale absolute path in every new conversation's tool description.
  const hint = 'No dedicated CDP browser is running for this conversation. ' +
    'Call cdp_start or click the CDP button in the composer toolbar; ' +
    'each conversation gets its own browser.'
  setLaunchHint(hint)
  const getLauncher = () => resolveLauncher(config)
  const titleSync = createBrowserTitleSync(ctx)
  try {
    titleSync.attach()
  } catch (err) {
    console.error(`[dsh-conversation-browser] conversation title sync skipped: ${err}`)
  }
  for (const tool of makeTools(hint, getLauncher, titleSync)) {
    try {
      ctx.tools.register(tool)
    } catch (err) {
      console.error(`[dsh-conversation-browser] ${tool.name} registration skipped: ${err}`)
    }
  }

  // CDP failures are written under <plugin>/cdp-errors for later analysis.
  // Logging observes committed session events and must never prevent the
  // plugin from loading, so a registration failure is reported and ignored.
  try {
    installErrorLogging(ctx)
  } catch (err) {
    console.error(`[dsh-conversation-browser] error logging skipped: ${err}`)
  }

  // The Web client's composer-toolbar button reaches status/start for the
  // current conversation through this authenticated route. Optional: without the Web
  // connection service (a bare tool host) the tools still work, minus the UI.
  ctx.inject(['connection'], (child) => {
    if (typeof child?.connection?.fetch?.register !== 'function') return
    registerControlHttp(child, { launcher: getLauncher, titleSync })
  })

  // Plugin-owned usage policy: it ships with the tools, and disappears when
  // the plugin is disabled, instead of living in a profile-wide prompt.
  ctx.inject(['systemPrompt'], (child) => {
    if (typeof child?.systemPrompt?.section !== 'function') return
    try {
      child.systemPrompt.section({
        name: 'dsh-conversation-browser',
        order: 1000,
        interpolate: false,
        text:
          'CDP browser tools: when a task needs several browser steps on one tab, prefer cdp_batch over separate cdp_* calls. ' +
          'Save reusable page JS as a file and call cdp_eval with file + args instead of resending its source. ' +
          'For data extraction, return only the fields you need from cdp_eval instead of dumping HTML or the whole DOM; ' +
          'use the read or snapshot batch steps for page text or structure. ' +
          'Each conversation has its own dedicated CDP browser; start it with cdp_start or the CDP button before using the other tools. ' +
          'Tabs stay scoped to the conversation, and another tab pool needs allSessions:true. ' +
          'Values over maxChars (default 8000) are clipped; the result includes truncated and the full temp-file path. ' +
          'Read that file for the rest instead of replaying a side-effecting step.',
      })
    } catch (err) {
      console.error(`[dsh-conversation-browser] system prompt section skipped: ${err}`)
    }
  })
}
