// Control surface for CDP browsers: one place that answers "is it running?"
// and one place that launches it through start-cdp.bat.
//
// With a sessionId, this is the current conversation's dedicated browser: its
// own profile, its own port, and a marker tab that proves which conversation
// the answering browser belongs to. Without a sessionId the legacy shared
// browser and its global port are used.
//
// The Web client's composer button reaches this module through the
// authenticated JSON route; the cdp_start tool calls the same functions, so the
// user action and the agent action always do the same thing.
import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, existsSync, openSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolvePort } from './cdp.js'
import { sessionBrowserEnvironment, sessionBrowserStatus } from './session-browser.js'

export const API_PATH = '/api/cdp-browser'
const PROBE_TIMEOUT_MS = 1200
const START_DEBOUNCE_MS = 15000
const START_WINDOW_MS = 45000
const LOG_PATH = join(tmpdir(), 'dsh-cdp-launcher.log')

// Launcher output goes to a log file: the batch script runs hidden once the Web
// button starts it, and a silent failure has to be diagnosable.
const log = (line) => {
  try {
    appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${line}\n`)
  } catch {
    /* logging must never break the action */
  }
}

const describe = (err) => {
  if (err?.name === 'TimeoutError') return `no answer within ${PROBE_TIMEOUT_MS}ms`
  if (err?.cause?.code) return String(err.cause.code)
  return err?.message ?? String(err)
}

/**
 * Is a CDP browser answering? With sessionId, verify that it belongs to this
 * conversation before reporting it as running.
 */
export async function browserStatus({ host = '127.0.0.1', port, sessionId = null } = {}) {
  if (sessionId) {
    const status = await sessionBrowserStatus(sessionId, { host })
    if (status.running) return status
    const launch = launches.get(sessionId)
    if (launch && Date.now() - launch.at < START_WINDOW_MS) {
      const withPort = status.port === null && launch.port ? { ...status, port: launch.port } : status
      if (launch.failed) {
        return { ...withPort, starting: false, launchFailed: true, error: launch.error ?? status.error }
      }
      if (!launch.finishedAt) {
        return { ...withPort, starting: true, ...(status.error ? { startingHint: status.error } : {}) }
      }
    }
    return status
  }

  const resolvedPort = port ?? resolvePort()
  try {
    const res = await fetch(`http://${host}:${resolvedPort}/json/version`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    if (!res.ok) return { running: false, port: resolvedPort, error: `CDP answered HTTP ${res.status}` }
    const info = await res.json().catch(() => null)
    return { running: true, port: resolvedPort, browser: info?.Browser ?? null }
  } catch (err) {
    return { running: false, port: resolvedPort, error: describe(err) }
  }
}

// A second click while the launcher is already running would start a second
// Chrome on the same profile; the launcher's profile hand-off would then drop
// its debug port. Debounce while the launch command is still running. Kept per
// conversation so two conversations can start their own browsers at the same time.
const launches = new Map()
let launchedAt = 0

/**
 * Whether a loopback port can be bound right now. Used only to pass the
 * recorded port to the legacy launcher as a fast path; when the port is
 * reserved or taken, the launcher must run its own picker instead.
 */
const portBindable = (port) => new Promise((resolve) => {
  const server = createServer()
  let settled = false
  const finish = (ok) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    try { server.close() } catch { /* already closed */ }
    resolve(ok)
  }
  const timer = setTimeout(() => finish(false), 1500)
  timer.unref?.()
  server.once('error', () => finish(false))
  server.listen({ host: '127.0.0.1', port, exclusive: true }, () => finish(true))
})

/** Ask the OS for a free loopback port that the dedicated launcher can bind. */
const pickFreePort = () => new Promise((resolve, reject) => {
  const server = createServer()
  let settled = false
  const finish = (error, port) => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    try { server.close() } catch { /* already closed */ }
    if (error) reject(error)
    else resolve(port)
  }
  const timer = setTimeout(() => finish(new Error('timed out choosing a free CDP port')), 1500)
  timer.unref?.()
  server.once('error', (error) => finish(error))
  server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
    const address = server.address()
    finish(null, address.port)
  })
})

/**
 * Start the bundled launcher when nothing answers. For a conversation this
 * starts its dedicated browser with no existing-browser reuse and no DSH GUI;
 * without a conversation it keeps the legacy shared-browser behavior.
 * Resolves immediately with the pre-launch status; the caller waits for the
 * browser separately (the Web client polls, the tool waits host-side).
 */
export async function startBrowser(launcherPath, { sessionId = null, title = null } = {}) {
  const current = await browserStatus(sessionId ? { sessionId } : {})
  if (current.running) {
    return { running: true, port: current.port, browser: current.browser, alreadyRunning: true }
  }
  if (sessionId && current.starting) {
    return { running: false, port: current.port ?? null, starting: true }
  }
  if (!launcherPath) {
    return { running: false, port: current.port ?? null, error: 'no launcher configured (config.launcher or DSH_CDP_LAUNCHER)' }
  }
  if (!existsSync(launcherPath)) {
    return { running: false, port: current.port ?? null, error: `launcher not found: ${launcherPath}` }
  }
  if (process.platform !== 'win32') {
    return { running: false, port: current.port ?? null, error: 'the bundled launcher is Windows-only' }
  }

  const now = Date.now()
  if (sessionId) {
    const previous = launches.get(sessionId)
    if (previous && !previous.failed && !previous.finishedAt && now - previous.at < START_WINDOW_MS) {
      return { running: false, port: current.port ?? null, starting: true }
    }
  } else if (now - launchedAt < START_DEBOUNCE_MS) {
    return { running: false, port: current.port ?? null, starting: true }
  }

  let logFd = null
  try {
    logFd = openSync(LOG_PATH, 'a')
  } catch {
    logFd = null
  }

  const childEnv = { ...process.env }
  let sessionPort = null
  if (sessionId) {
    // The dedicated branch of start-cdp.bat ignores inherited port/profile
    // choices and launches this conversation's browser with its own identity.
    Object.assign(childEnv, sessionBrowserEnvironment(sessionId, title))
    try {
      sessionPort = await pickFreePort()
    } catch (err) {
      if (logFd !== null) closeSync(logFd)
      log(`could not choose session port${sessionId ? ` session ${sessionId}` : ''}: ${err?.message ?? err}`)
      return { running: false, port: current.port ?? null, error: `could not choose a free CDP port: ${err?.message ?? err}` }
    }
    childEnv.DSH_CDP_PORT = String(sessionPort)
    delete childEnv.DSH_CDP_NO_MINT
    delete childEnv.DSH_CDP_NO_RESTART
  } else if (!childEnv.DSH_CDP_PORT && current.port && await portBindable(current.port)) {
    // Give the legacy launcher the known-free CDP port so it does not probe
    // every candidate (slow, and each probe is another console process).
    childEnv.DSH_CDP_PORT = String(current.port)
  }

  const entry = { at: now, failed: false, finishedAt: null, error: null, port: sessionPort }
  if (sessionId) launches.set(sessionId, entry)
  else launchedAt = now

  try {
    // Keep the child attached: on Windows, detached:true conflicts with
    // windowsHide (DETACHED_PROCESS vs CREATE_NO_WINDOW), so the batch's
    // cmd/PowerShell/curl grandchildren become visible console windows. The
    // launcher exits by itself and stdin is NUL, so its `pause` returns at once.
    log(`spawning${sessionId ? ` session ${sessionId} on port ${sessionPort}` : ''}: ${launcherPath}`)
    const child = spawn('cmd.exe', ['/d', '/s', '/c', `"${launcherPath}"`], {
      detached: false,
      env: childEnv,
      stdio: ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'],
      windowsHide: true,
      // cmd.exe consumes its own quoting: without verbatim arguments Node turns
      // `"C:\...\start-cdp.bat"` into `\"C:\...\start-cdp.bat\"`, which cmd then
      // reports as "not recognized" (exit 1) and the browser never starts.
      windowsVerbatimArguments: true,
    })
    if (logFd !== null) closeSync(logFd)
    logFd = null
    child.on('error', (err) => {
      entry.failed = true
      entry.error = err?.message ?? String(err)
      if (!sessionId) launchedAt = 0
      log(`spawn error${sessionId ? ` session ${sessionId}` : ''}: ${entry.error}`)
    })
    child.on('exit', (code, signal) => {
      entry.finishedAt = Date.now()
      // A failed launcher must be retryable immediately; a successful one keeps
      // the debounce so a double click cannot spawn two browsers.
      if (code !== 0) {
        entry.failed = true
        entry.error = `launcher exited with code ${code}${signal ? ` (${signal})` : ''}`
        if (!sessionId) launchedAt = 0
      }
      log(`launcher exited${sessionId ? ` session ${sessionId}` : ''}: code=${code} signal=${signal}`)
    })
    child.unref()
    log(`spawned pid ${child.pid}`)
  } catch (err) {
    entry.failed = true
    entry.error = err?.message ?? String(err)
    if (!sessionId) launchedAt = 0
    if (logFd !== null) closeSync(logFd)
    log(`spawn threw: ${entry.error}`)
    return { running: false, port: current.port ?? null, error: entry.error }
  }
  return { running: false, port: current.port ?? sessionPort, starting: true }
}

/** Wait until the browser answers; resolves the last status either way. */
export async function waitForBrowser({ host, port, sessionId = null, timeoutMs = 20000, intervalMs = 500 } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = await browserStatus(sessionId ? { sessionId, host } : { host, port })
  while (!last.running && Date.now() < deadline) {
    if (last.launchFailed) break
    await new Promise((resolve) => { setTimeout(resolve, intervalMs) })
    last = await browserStatus(sessionId ? { sessionId, host } : { host, port })
  }
  return last
}

/** Register the JSON route the Web client calls (status + start). */
export function registerControlHttp(ctx, { launcher, titleSync } = {}) {
  const json = (value, status = 200) =>
    new Response(JSON.stringify(value), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })

  return ctx.effect(
    () => ctx.connection.fetch.register({
      path: API_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        let body
        try {
          body = await request.json()
        } catch {
          return json({ ok: false, error: 'invalid JSON' }, 400)
        }
        const action = typeof body?.action === 'string' ? body.action : ''
        const rawSession = body?.sessionId
        if (rawSession !== undefined && rawSession !== null &&
            (typeof rawSession !== 'string' || !rawSession || rawSession.length > 256)) {
          return json({ ok: false, error: 'invalid sessionId' }, 400)
        }
        const sessionId = rawSession ?? null
        try {
          if (action === 'status') {
            return json({ ok: true, ...(await browserStatus(sessionId ? { sessionId } : {})) })
          }
          if (action === 'start') {
            const title = sessionId && typeof titleSync?.read === 'function'
              ? await titleSync.read(sessionId)
              : null
            const result = await startBrowser(
              typeof launcher === 'function' ? launcher() : launcher,
              { sessionId, title },
            )
            // A fresh launch already carries the title in its marker URL, but
            // the title may have changed while the browser was starting (and a
            // browser that was already running may still show the old one).
            // Sync once this browser is ready, without blocking the response.
            if (sessionId && !result.error && typeof titleSync?.sync === 'function') {
              const ready = result.running
                ? Promise.resolve(result)
                : waitForBrowser({ sessionId, timeoutMs: 25000 })
              void ready
                .then((status) => (status?.running ? titleSync.sync(sessionId) : null))
                .catch(() => {})
            }
            return result.error
              ? json({ ok: false, error: result.error, running: false, port: result.port ?? null }, 400)
              : json({ ok: true, ...result })
          }
          return json({ ok: false, error: `unknown action: ${action}` }, 400)
        } catch (err) {
          return json({ ok: false, error: err?.message ?? String(err) }, 500)
        }
      },
    }),
    'dsh-conversation-browser: control API',
  )
}
