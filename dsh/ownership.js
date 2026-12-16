// Which DSH conversation owns which browser tab.
//
// A browser tab itself has no owner field, so ownership lives in a small JSON
// file beside the dedicated Chrome profile. Keeping it on disk (instead of only
// in module memory) makes the isolation survive a Host reload and lets two DSH
// Hosts using the same CDP browser agree on who owns a tab.
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { browserProfileDir, stateDirectory } from './cdp.js'
import { withFileLock } from './lockfile.js'

export const OWNERS_FILE = 'owners.json'

export const ownersFilePath = () =>
  join(browserProfileDir(), 'dsh-cdp', OWNERS_FILE)

/** Ownership belongs to one browser instance (host + port), not to a Chrome profile. */
export const ownersFilePathFor = (host = '127.0.0.1', port) =>
  join(
    stateDirectory(),
    'owners',
    `${String(host).replace(/[^a-zA-Z0-9._-]/gu, '_')}-${port}.json`,
  )

const empty = () => ({ version: 1, owners: {} })

const validRecord = (record) =>
  record && typeof record === 'object' && typeof record.sessionId === 'string' && record.sessionId.length > 0

function normalize(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty()
  const owners = {}
  if (raw.owners && typeof raw.owners === 'object' && !Array.isArray(raw.owners)) {
    for (const [targetId, record] of Object.entries(raw.owners)) {
      if (typeof targetId !== 'string' || !targetId || !validRecord(record)) continue
      owners[targetId] = {
        sessionId: record.sessionId,
        at: Number.isFinite(Number(record.at)) ? Number(record.at) : 0,
      }
    }
  }
  return { version: 1, owners }
}

export class OwnershipStore {
  constructor({ file = ownersFilePath() } = {}) {
    this.file = file
    this.lockPath = `${file}.lock`
  }

  async #load() {
    let text
    try {
      text = await readFile(this.file, 'utf8')
    } catch (err) {
      if (err?.code === 'ENOENT') return empty()
      throw err
    }
    try {
      return normalize(JSON.parse(text))
    } catch {
      // A torn/edited file must not take the tools down. Claiming a target
      // again recreates a valid file.
      return empty()
    }
  }

  async #save(data) {
    await mkdir(dirname(this.file), { recursive: true })
    const text = JSON.stringify(data, null, 2)
    const temp = `${this.file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
    await writeFile(temp, text, 'utf8')
    try {
      await rename(temp, this.file)
    } catch {
      // Some Windows filesystems refuse rename-over-existing; the directory
      // lock already excludes readers, so a direct write is still consistent.
      await writeFile(this.file, text, 'utf8')
      await rm(temp, { force: true }).catch(() => {})
    }
  }

  /** @returns {Promise<Record<string, {sessionId: string, at: number}>>} */
  async readAll() {
    return withFileLock(this.lockPath, async () => (await this.#load()).owners)
  }

  async ownerOf(targetId) {
    const owners = await this.readAll()
    return owners[targetId] ?? null
  }

  /**
   * Claim an unowned target, or confirm an existing claim. A target already
   * owned by another conversation is never taken over.
   */
  async claim(targetId, sessionId) {
    return withFileLock(this.lockPath, async () => {
      const data = await this.#load()
      const existing = data.owners[targetId] ?? null
      if (existing && existing.sessionId !== sessionId) {
        return { ok: false, owner: existing }
      }
      const owner = existing ?? { sessionId, at: Date.now() }
      if (!existing) {
        data.owners[targetId] = owner
        await this.#save(data)
      }
      return { ok: true, owner }
    })
  }

  async release(targetIds) {
    const ids = Array.isArray(targetIds) ? targetIds : [targetIds]
    if (ids.length === 0) return 0
    return withFileLock(this.lockPath, async () => {
      const data = await this.#load()
      let removed = 0
      for (const id of ids) {
        if (Object.prototype.hasOwnProperty.call(data.owners, id)) {
          delete data.owners[id]
          removed++
        }
      }
      if (removed) await this.#save(data)
      return removed
    })
  }

  /** Drop records whose target no longer exists. */
  async prune(presentTargetIds) {
    const present = new Set(presentTargetIds)
    return withFileLock(this.lockPath, async () => {
      const data = await this.#load()
      let removed = 0
      for (const id of Object.keys(data.owners)) {
        if (!present.has(id)) {
          delete data.owners[id]
          removed++
        }
      }
      if (removed) await this.#save(data)
      return removed
    })
  }
}

export const defaultOwnership = new OwnershipStore()
