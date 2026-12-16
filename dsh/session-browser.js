// Identity and endpoint helpers for one conversation's dedicated CDP browser.
//
// Each conversation gets its own Chrome profile and its own debug port. A
// stale port can later be reused by another conversation's browser, so the
// recorded port alone is not proof of identity. The launcher opens a marker tab
// whose URL carries a hash of the conversation id; only that browser contains
// it. Status checks and every tool call verify the marker before connecting.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PORT_FILE, stateDirectory } from './cdp.js'

export const SESSION_MARKER_TITLE = 'DSH-CDP'
export const SESSION_MARKER_URL_PREFIX =
  `data:text/html,<title>${SESSION_MARKER_TITLE}</title>#`
const SESSION_MARKER_URL_HEAD = 'data:text/html,<title>'
export const SESSION_PORT_START = 7311
export const SESSION_PORT_END = 7450

const digestOf = (sessionId) => createHash('sha256').update(String(sessionId)).digest('hex')

const escapeHtml = (text) =>
  text.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')

const markerTitle = (title) => {
  if (typeof title !== 'string') return SESSION_MARKER_TITLE
  const clean = title.toWellFormed().replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  return clean || SESSION_MARKER_TITLE
}

export function sessionBrowserToken(sessionId) {
  return digestOf(sessionId).slice(0, 24)
}

export function sessionBrowserProfileDir(sessionId) {
  return join(stateDirectory(), 'profiles', sessionBrowserToken(sessionId))
}

export const sessionBrowserPortFile = (sessionId) =>
  join(sessionBrowserProfileDir(sessionId), PORT_FILE)

export function readSessionBrowserPort(sessionId) {
  try {
    const port = Number(readFileSync(sessionBrowserPortFile(sessionId), 'utf8').trim())
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

/**
 * The marker page both proves the browser's identity and gives the default
 * window its conversation title. The title is percent-encoded so characters
 * such as `#` cannot end the data URL's content early. The fragment still
 * carries only the conversation token, so later renames do not affect
 * verification.
 */
export const sessionBrowserMarker = (sessionId, title) => {
  const token = sessionBrowserToken(sessionId)
  if (title === undefined || title === null) return SESSION_MARKER_URL_PREFIX + token
  return `${SESSION_MARKER_URL_HEAD}${encodeURIComponent(escapeHtml(markerTitle(title)))}</title>#${token}`
}

export const isSessionMarkerUrl = (url) => {
  if (typeof url !== 'string') return false
  if (url.startsWith(SESSION_MARKER_URL_PREFIX)) return true
  if (!url.startsWith(SESSION_MARKER_URL_HEAD)) return false
  const end = url.indexOf('</title>#')
  return end > SESSION_MARKER_URL_HEAD.length && end + '</title>#'.length < url.length
}

/** Identity check that tolerates the marker page's conversation title. */
export const isSessionBrowserMarkerFor = (url, sessionId) =>
  isSessionMarkerUrl(url) && url.endsWith(`#${sessionBrowserToken(sessionId)}`)

/**
 * Candidate ports for the launcher. Rotating the range by the session hash
 * makes two conversations starting at the same moment very unlikely to race
 * for the same first free port.
 */
export function sessionPortCandidates(
  sessionId,
  { from = SESSION_PORT_START, to = SESSION_PORT_END } = {},
) {
  const count = to - from + 1
  if (!Number.isInteger(count) || count <= 0) return [from]
  const offset = Number.parseInt(digestOf(sessionId).slice(24, 32), 16) % count
  return Array.from({ length: count }, (_, index) => from + ((offset + index) % count))
}

/** Verify that the browser answering on `port` is the one opened for this conversation. */
export async function verifySessionBrowser(
  sessionId,
  { host = '127.0.0.1', port, timeoutMs = 1500 } = {},
) {
  if (!port) return false
  try {
    const res = await fetch(`http://${host}:${port}/json/list`, {
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) return false
    const list = await res.json()
    return Array.isArray(list) && list.some((target) =>
      target?.type === 'page' && isSessionBrowserMarkerFor(target.url, sessionId)
    )
  } catch {
    return false
  }
}

export async function sessionBrowserStatus(sessionId, { host = '127.0.0.1' } = {}) {
  const port = readSessionBrowserPort(sessionId)
  if (!port) return { running: false, port: null }
  if (!(await verifySessionBrowser(sessionId, { host, port }))) {
    return {
      running: false,
      port,
      error: 'the recorded CDP port is not this conversation browser',
    }
  }
  try {
    const res = await fetch(`http://${host}:${port}/json/version`, {
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return { running: false, port, error: `CDP answered HTTP ${res.status}` }
    const info = await res.json().catch(() => null)
    return { running: true, port, browser: info?.Browser ?? null }
  } catch (err) {
    return {
      running: false,
      port,
      error: err?.name === 'TimeoutError' ? 'CDP did not answer in time' : String(err?.message ?? err),
    }
  }
}

export function sessionBrowserEnvironment(sessionId, title) {
  return {
    DSH_CDP_PROFILE: sessionBrowserProfileDir(sessionId),
    DSH_CDP_DEDICATED: '1',
    DSH_CDP_START_URL: sessionBrowserMarker(sessionId, title),
  }
}
