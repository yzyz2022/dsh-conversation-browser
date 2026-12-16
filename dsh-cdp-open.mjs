#!/usr/bin/env node
/**
 * dsh-cdp-open.mjs — 在带 CDP 调试端口的 Chrome 里打开“已认证”的 DSH Web GUI。
 *
 * 背景：直接打开 DSH Web 根地址会看到登录页（0.2.x 是
 * "dsh web authentication required"，0.3+ 是 "Connect to this Host"）。
 * 端口由桌面端随机选择（--port 0），当前 DSH 进程通过 DSH_WEB_URL 给出它。
 *
 * 本脚本做的事：
 *   1. 优先使用 DSH_WEB_URL 的端口；否则从 netstat 列出回环端口，找返回 401
 *      且内容是 DSH 登录页的那个；
 *   2. 从 $DSH_HOME/.credentials.yaml 的 client-connection/browser-session
 *      记录读取密钥，按 DSH 自己的 cookie 格式（v1.<payload>.<HMAC-SHA256>，
 *      名字为 dsh-auth-<sha256(authority)>）签一个 HttpOnly cookie；
 *   3. 通过 CDP 的 Network.setCookie 把 cookie 注入调试浏览器（cookie 按
 *      主机绑定，所以对当前端口立即生效），再 Page.navigate 打开 GUI。
 *
 * 效果等价于在登录页填一次 Settings → Remote connection 的登录链接。
 * 不想让它读本地密钥时：--no-mint，或改用手动 token 模式（见下）。
 *
 * 用法：
 *   node dsh-cdp-open.mjs                          # 自动发现 + 注入 + 打开
 *   node dsh-cdp-open.mjs --dsh-port 10472         # 跳过端口发现
 *   node dsh-cdp-open.mjs "http://127.0.0.1:7196/?token=xxx"   # 手动 token 模式
 *   node dsh-cdp-open.mjs --url https://example.com
 *   node dsh-cdp-open.mjs --no-mint                # 只用 --url，不读密钥
 *   node dsh-cdp-open.mjs --offscreen              # 打开后把 Chrome 停到屏幕外（不抢前台）
 *   node dsh-cdp-open.mjs --activate               # 把 Chrome 窗口移回屏幕并激活 GUI
 *
 * 选项：--cdp-port <n>(默认 7311)  --wait-ms <n>(默认 20000)  --ttl-days <n>(默认 30)
 *      --offscreen(默认由 start-cdp.bat 传入)  --activate(覆盖 offscreen，显示窗口)
 */
import { execFileSync } from 'node:child_process'
import { credentialsPath, isDshAuthText, mintBrowserCookie, readBrowserSessionSecret } from './dsh/auth.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ---- args -----------------------------------------------------------------
function parseArgs(argv) {
  const out = { cdpPort: 7311, waitMs: 20000, ttlDays: 30, url: null, dshPort: null, noMint: false, dryRun: false, activate: false, offscreen: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--cdp-port') out.cdpPort = Number(argv[++i])
    else if (a === '--dsh-port') out.dshPort = Number(argv[++i])
    else if (a === '--wait-ms') out.waitMs = Number(argv[++i])
    else if (a === '--ttl-days') out.ttlDays = Number(argv[++i])
    else if (a === '--url') out.url = argv[++i]
    else if (a === '--no-mint') out.noMint = true
    else if (a === '--dry-run') out.dryRun = true
    else if (a === '--activate') out.activate = true
    else if (a === '--offscreen' || a === '--minimize') out.offscreen = true
    else if (a === '-h' || a === '--help') out.help = true
    else if (!a.startsWith('--')) out.url = a
  }
  return out
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log('usage: node dsh-cdp-open.mjs [--cdp-port 7311] [--dsh-port N] [--url URL] [--no-mint] [--wait-ms N] [--ttl-days N] [--offscreen] [--activate]')
  process.exit(0)
}

// ---- CDP plumbing ---------------------------------------------------------
async function cdpFetch(port, pathname, init) {
  const res = await fetch(`http://127.0.0.1:${port}${pathname}`, { signal: AbortSignal.timeout(3000), ...init })
  return res
}

/** One page evaluation over an existing CDP session (bounded, value only). */
async function evaluate(cdp, expression, timeoutMs = 15000) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs)
  if (r.exceptionDetails) throw new Error(`page exception: ${r.exceptionDetails.text ?? ''}`)
  return r.result?.value
}

async function waitForCdp(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let last = 'no attempt'
  for (;;) {
    try {
      const res = await cdpFetch(port, '/json/version')
      if (res.ok) return await res.json()
      last = `HTTP ${res.status}`
    } catch (error) {
      last = error?.message ?? String(error)
    }
    if (Date.now() > deadline) throw new Error(`CDP on 127.0.0.1:${port} not ready after ${timeoutMs}ms (${last})`)
    await sleep(250)
  }
}

/** Tiny CDP client with per-request timeout — never hang forever on a mute browser. */
function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl)
    const pending = new Map()
    let nextId = 0
    let closed = false

    const failAll = (error) => {
      closed = true
      for (const [, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(error)
      }
      pending.clear()
    }

    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}, timeoutMs = 10000) {
          if (closed) return Promise.reject(new Error('CDP socket already closed'))
          const id = ++nextId
          return new Promise((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id)
              rej(new Error(`CDP ${method} timed out after ${timeoutMs}ms`))
            }, timeoutMs)
            pending.set(id, { resolve: res, reject: rej, timer })
            ws.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          try { ws.close() } catch { /* noop */ }
        },
      })
    })

    ws.addEventListener('message', (event) => {
      let msg
      try { msg = JSON.parse(String(event.data)) } catch { return }
      if (msg.id === undefined) return
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(`${msg.error.message} (code ${msg.error.code})`))
      else entry.resolve(msg.result)
    })

    ws.addEventListener('error', () => {
      failAll(new Error(`CDP websocket failed: ${wsUrl}`))
      reject(new Error(`CDP websocket failed: ${wsUrl}`))
    })
    ws.addEventListener('close', () => failAll(new Error('CDP websocket closed')))
  })
}

/** Open a background tab (about:blank) and return its page-level websocket URL. */
async function newTab(cdpPort) {
  // Prefer CDP Target.createTarget({background:true}): /json/new activates the
  // window, which raises a minimized Chrome.
  try {
    const infoRes = await cdpFetch(cdpPort, '/json/version')
    if (infoRes.ok) {
      const info = await infoRes.json()
      if (info?.webSocketDebuggerUrl) {
        const browser = await connect(info.webSocketDebuggerUrl)
        try {
          const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', background: true, newWindow: false }, 10000)
          if (targetId) {
            const list = await (await cdpFetch(cdpPort, '/json/list')).json()
            const found = (Array.isArray(list) ? list : []).find((t) => t.id === targetId)
            if (found?.webSocketDebuggerUrl) return found
            return {
              id: targetId,
              type: 'page',
              url: 'about:blank',
              webSocketDebuggerUrl: `ws://127.0.0.1:${cdpPort}/devtools/page/${targetId}`,
            }
          }
        } finally {
          browser.close()
        }
      }
    }
  } catch { /* fall through to the HTTP endpoint */ }

  for (const method of ['PUT', 'GET']) {
    try {
      const res = await cdpFetch(cdpPort, `/json/new?${encodeURIComponent('about:blank')}`, { method })
      if (!res.ok) continue
      const target = await res.json()
      if (target?.webSocketDebuggerUrl) return target
    } catch { /* try next verb */ }
  }
  const res = await cdpFetch(cdpPort, '/json/list')
  const targets = await res.json()
  const page = (Array.isArray(targets) ? targets : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  if (!page) throw new Error('no CDP page target available')
  return page
}

/** Pick a tab to drive: the one already showing `url`, else a spare blank tab, else a fresh one. */
async function pickTab(cdpPort, url) {
  let pages = []
  try {
    const res = await cdpFetch(cdpPort, '/json/list')
    const list = await res.json()
    pages = (Array.isArray(list) ? list : []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl)
  } catch { /* fall through to /json/new */ }

  const norm = (value) => String(value).replace(/\/$/u, '')
  const same = pages.find((page) => norm(page.url) === norm(url))
  if (same) return same
  const blank = pages.find((page) => page.url === 'about:blank')
  if (blank) return blank
  return await newTab(cdpPort)
}

/** Bring the target tab to the foreground (HTTP form of Target.activateTarget). */
async function activateTab(cdpPort, targetId) {
  if (!targetId) return
  try {
    await cdpFetch(cdpPort, `/json/activate/${encodeURIComponent(targetId)}`)
  } catch { /* cosmetic only */ }
}

/** Apply one window-state or position update; Chrome rejects both in one call. */
async function setWindowBounds(version, targetId, state, position) {
  if (!version?.webSocketDebuggerUrl) throw new Error('browser websocket url missing')
  const browser = await connect(version.webSocketDebuggerUrl)
  try {
    const { windowId } = await browser.send('Browser.getWindowForTarget', { targetId }, 5000)
    if (state) await browser.send('Browser.setWindowBounds', { windowId, bounds: { windowState: state } }, 5000)
    if (position) await browser.send('Browser.setWindowBounds', { windowId, bounds: position }, 5000)
  } finally {
    browser.close()
  }
}

/**
 * Park Chrome far off-screen in normal state. A minimized window stops
 * compositing and Page.captureScreenshot times out, so off-screen is the
 * invisible-but-renderable equivalent.
 */
async function parkWindow(version, targetId) {
  await setWindowBounds(version, targetId, 'normal', { left: -16384, top: -16384 })
}

/** Move Chrome back on-screen and activate the GUI tab. */
async function showWindow(version, targetId, cdpPort) {
  await setWindowBounds(version, targetId, 'normal', { left: 10, top: 10 })
  await activateTab(cdpPort, targetId)
}

function listeningPorts() {
  let text
  try {
    text = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true })
  } catch (error) {
    throw new Error(
      `cannot list listening ports (netstat failed: ${error?.code ?? error?.message}); ` +
        'pass --dsh-port <port> or a full token URL instead'
    )
  }
  const ports = new Set()
  for (const line of text.split(/\r?\n/u)) {
    const m = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING/i)
    if (!m) continue
    const host = m[1]
    if (!['127.0.0.1', '0.0.0.0', '[::]', '[::1]', '::', '::1'].includes(host)) continue
    const port = Number(m[2])
    if (port >= 1024) ports.add(port)
  }
  return [...ports]
}

/** Probe candidate ports for the DSH web server (401 + DSH login page). */
async function findDshPort(candidates) {
  const found = []
  await Promise.all(candidates.map(async (port) => {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(600) })
      const body = await res.text()
      if (res.status === 401 && isDshAuthText(body)) found.push(port)
    } catch { /* not it */ }
  }))
  // Highest port first: the newest instance is usually the one you are looking at.
  return found.sort((a, b) => b - a)
}

async function verifyCookie(port, cookie) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { cookie: `${cookie.name}=${cookie.value}` },
      signal: AbortSignal.timeout(3000),
    })
    const body = await res.text()
    if (res.ok && body.includes('<base')) return 'ok'
    if (res.status === 401) return 'rejected'
    return `unexpected HTTP ${res.status}`
  } catch (error) {
    return `unreachable (${error?.cause?.code ?? error?.message ?? 'fetch failed'})`
  }
}

function dshPortFromEnv() {
  const raw = process.env.DSH_WEB_URL
  if (!raw) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return null
    const port = Number(url.port || 80)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

async function resolveGuiUrl() {
  if (args.url) return { url: args.url, mode: 'explicit', cookie: null }

  const secret = args.noMint ? null : readBrowserSessionSecret()
  const hintedPort = args.dshPort ?? dshPortFromEnv()
  let candidatePorts
  if (hintedPort) candidatePorts = [hintedPort]
  else {
    candidatePorts = listeningPorts().filter((port) => port !== args.cdpPort)
    if (candidatePorts.length === 0) throw new Error('no loopback listeners found — is dsh web running?')
  }

  const dshPorts = hintedPort ? [hintedPort] : await findDshPort(candidatePorts)
  if (dshPorts.length === 0) {
    throw new Error('no DSH web server on 127.0.0.1 (no 401 DSH login-page responder)')
  }
  const urlFor = (port) => `http://127.0.0.1:${port}/`

  if (!secret) {
    if (dshPorts.length > 1) {
      console.warn(`[warn] multiple DSH-looking ports: ${dshPorts.join(', ')} — using ${dshPorts[0]}`)
    }
    return { url: urlFor(dshPorts[0]), mode: 'unauthenticated', cookie: null }
  }

  // A dsh web process keeps the signing secret it loaded when it started, while
  // .credentials.yaml only holds the newest record. A long-running instance can
  // therefore reject a cookie that a freshly started one accepts, and the
  // highest port is not necessarily the one you are looking at. Verify every
  // candidate and use the port that really accepts instead of guessing.
  const rejected = []
  for (const port of dshPorts) {
    const cookie = mintBrowserCookie(secret, `127.0.0.1:${port}`, args.ttlDays)
    const verdict = await verifyCookie(port, cookie)
    if (verdict === 'ok') {
      if (dshPorts.length > 1) {
        console.warn(`[warn] DSH-looking ports: ${dshPorts.join(', ')} — authenticated on ${port}`)
      }
      return { url: urlFor(port), mode: 'cookie', cookie, port }
    }
    rejected.push(`${port}: ${verdict}`)
  }
  throw new Error(
    `no DSH web port accepted the minted browser-session cookie (${rejected.join(', ')}).\n` +
      `    The record in ${credentialsPath()} only matches a dsh web that\n` +
      `    loaded it; a process started before that record was replaced keeps the old secret.\n` +
      `    Use a login token URL from DSH Settings → Remote connection (or the ?token=... URL printed by that dsh web) instead:\n` +
      `      start-cdp.bat "http://127.0.0.1:<port>/?token=<token>"`
  )
}

// ---- main -----------------------------------------------------------------
async function main() {
  if (args.dryRun) {
    const resolved = await resolveGuiUrl()
    console.log(JSON.stringify({
      url: resolved.url,
      mode: resolved.mode,
      dshPort: resolved.port ?? null,
      cookie: resolved.cookie ? `${resolved.cookie.name}=<minted, ${String(resolved.cookie.value).length} chars>` : null,
    }, null, 2))
    return
  }

  const version = await waitForCdp(args.cdpPort, args.waitMs)
  const { url, mode, cookie, port } = await resolveGuiUrl()
  const target = await pickTab(args.cdpPort, url)
  const cdp = await connect(target.webSocketDebuggerUrl)

  try {
    await cdp.send('Network.enable')
    await cdp.send('Page.enable')

    if (cookie) {
      const res = await cdp.send('Network.setCookie', {
        name: cookie.name,
        value: cookie.value,
        url,
        path: '/',
        httpOnly: true,
        sameSite: 'Strict',
        expires: Math.floor(cookie.expiresAt / 1000),
      })
      if (res?.success === false) throw new Error('Network.setCookie was rejected by the browser')
    }

    await cdp.send('Page.navigate', { url }, 15000)
    await sleep(1200)

    const pageText = () =>
      evaluate(cdp, 'document.body ? document.body.innerText.slice(0, 200) : ""').catch(() => '')

    // Self-heal: if SameSite kept the cookie off the first navigation, one reload is enough.
    if (cookie) {
      const text = await pageText()
      if (typeof text === 'string' && isDshAuthText(text)) {
        await cdp.send('Page.reload', {}, 15000)
        await sleep(1200)
      }
      const after = await pageText()
      if (typeof after === 'string' && isDshAuthText(after)) {
        throw new Error(
          `127.0.0.1:${port} still answers with its login page after injecting the cookie.\n` +
            `    Use a login token URL from DSH Settings → Remote connection (or the ?token=... URL printed by that dsh web):\n` +
            `      start-cdp.bat "${url}?token=<token>"`
        )
      }
    }

    // Prove the window is not timer-throttled: a hidden tab clamps timers to
    // ~1s (later ~1/min) unless Chrome was started with the anti-throttle flags.
    const timers = await evaluate(cdp, `(async () => {
      const start = performance.now()
      await new Promise((resolve) => setTimeout(resolve, 200))
      return { hidden: document.hidden, ms: Math.round(performance.now() - start) }
    })()`).catch(() => null)

    const host = version?.Browser ? `Chrome ${String(version.Browser).replace(/^Chrome\//u, '')}` : 'Chrome'
    if (args.activate) {
      await showWindow(version, target.id, args.cdpPort)
    } else if (args.offscreen) {
      await parkWindow(version, target.id).catch((error) => {
        console.warn(`[warn] could not park the browser window off-screen: ${error?.message ?? error}`)
      })
    }
    console.log(`[ok] ${host} · CDP 127.0.0.1:${args.cdpPort}${port ? ` · DSH 127.0.0.1:${port}` : ''}`)
    console.log(`[ok] opened ${url} (${mode === 'cookie' ? 'auth cookie injected' : mode})${args.activate ? '' : ' · window parked off-screen'}`)
    if (timers && timers.hidden && timers.ms > 350) {
      console.warn(
        `[warn] hidden-tab timers are clamped (200ms -> ${timers.ms}ms), so in-page waits run late. ` +
          'start-cdp.bat passes --disable-background-timer-throttling; if this browser was started ' +
          'another way, relaunch it through start-cdp.bat.'
      )
    } else if (timers) {
      console.log(`[ok] timers unclamped (200ms -> ${timers.ms}ms, tab hidden: ${String(timers.hidden)})`)
    }
  } finally {
    cdp.close()
  }
}

main().catch((error) => {
  console.error(`[x] ${error?.message ?? error}`)
  // Let the event loop drain instead of process.exit(): a hard exit while a
  // socket/timer is closing can trip a libuv assertion on Windows.
  process.exitCode = 1
})
