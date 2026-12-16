// DSH browser-session authentication shared by the host plugin and the
// standalone launcher (dsh-cdp-open.mjs).
//
// DSH 0.3.0 renders a new unauthenticated page ("Connect to this Host") and
// removed the old ctx.connection.authenticatedUrl() helper, but the local
// browser-session cookie contract is unchanged. Mint that cookie from the
// persisted client-connection record instead of depending on that helper.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, createHmac } from 'node:crypto'

const DAY = 86_400_000
const COOKIE_PREFIX = 'dsh-auth-'
const BROWSER_SESSION_RECORD = 'client-connection/browser-session'

export const dshHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
export const credentialsPath = (home = dshHome()) => path.join(home, '.credentials.yaml')

const b64url = (value) =>
  Buffer.from(value).toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')

/**
 * Read the 32-byte signing secret of the local browser-session grant.
 * The credentials file also stores client-remote-connection/browser-session in
 * DSH 0.3+, so match that record explicitly rather than taking the first
 * `secret:` in the file.
 */
export function readBrowserSessionSecret(home = dshHome()) {
  const file = credentialsPath(home)
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    throw new Error(`cannot read ${file}`)
  }
  const lines = text.split(/\r?\n/u)
  let recordIndent = null
  for (const line of lines) {
    if (recordIndent === null) {
      if (/^\s*(?:["']?)client-connection\/browser-session(?:["']?):\s*(?:#.*)?$/u.test(line)) {
        recordIndent = line.match(/^\s*/u)[0].length
      }
      continue
    }
    if (!line.trim() || /^\s*#/u.test(line)) continue
    const indent = line.match(/^\s*/u)[0].length
    if (indent <= recordIndent) break
    const match = line.match(/^\s*secret:\s*["']?([A-Za-z0-9_-]{43})["']?\s*(?:#.*)?$/u)
    if (!match) continue
    const raw = match[1].replaceAll('-', '+').replaceAll('_', '/')
    const secret = Buffer.from(raw + '='.repeat((4 - (raw.length % 4)) % 4), 'base64')
    if (secret.byteLength !== 32) throw new Error('browser-session secret has unexpected length')
    return secret
  }
  throw new Error(`no browser-session secret for ${BROWSER_SESSION_RECORD} in ${file}`)
}

/** Mirror of DSH's BrowserAuth cookie: authority-bound name + HMAC-SHA256 payload. */
export function mintBrowserCookie(secret, authority, ttlDays = 30) {
  const issuedAt = Date.now()
  const expiresAt = issuedAt + ttlDays * DAY
  const payload = { version: 1, authority, issuedAt, expiresAt }
  const body = b64url(JSON.stringify(payload))
  const value = `v1.${body}.${b64url(createHmac('sha256', secret).update(body).digest())}`
  const name = COOKIE_PREFIX + b64url(createHash('sha256').update(authority).digest())
  return { name, value, expiresAt }
}

/**
 * Both the pre-0.3.0 marker and the 0.3.0+ login page. The 0.3+ page is
 * localized in the browser (English or Chinese), while the raw HTML carries
 * both strings; accept both titles and both token-login labels.
 */
export const isDshAuthText = (text) =>
  typeof text === 'string' &&
  (text.includes('dsh web authentication required') ||
    text.includes('Connect to this Host') ||
    text.includes('连接到此 Host') ||
    text.includes('Enter a login token or link') ||
    text.includes('输入登录令牌或链接'))
