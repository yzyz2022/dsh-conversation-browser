// Conversation-scoped tab selection.
//
// Every cdp_* tool call arrives with the calling Agent's Session id. Tabs that
// the conversation opens (or explicitly adopts by targetId) are recorded in the
// ownership store. Normal targeting then only sees those tabs, so two
// conversations that both work on http://localhost:5173 get separate tabs
// instead of navigating or closing each other's page.
import { DEFAULTS, openTarget, targets as defaultTargets } from './cdp.js'
import { withLocalLock } from './lockfile.js'
import { defaultOwnership } from './ownership.js'
import { isSessionMarkerUrl } from './session-browser.js'

const publicTargets = (list) => list.filter((target) => !isSessionMarkerUrl(target.url))
const pageTargets = (list) => publicTargets(list).filter(
  (target) => target.type === 'page' && target.webSocketDebuggerUrl
)

const foreignMessage = (targetId) =>
  `target ${targetId} belongs to another conversation; pass allSessions:true to use it explicitly`

/**
 * The ownership key for a tool call. A visible conversation owns its tabs; a
 * subagent Session resolves to the top-level conversation it belongs to, so
 * delegating browser work does not accidentally split one conversation's tabs
 * into unrelated pools. Side conversations and rewinds are user-visible
 * Sessions of their own, so they keep their own key.
 */
export function conversationIdOf(exec) {
  const agent = exec?.agent
  const own = typeof agent?.id === 'string' && agent.id ? agent.id : null
  if (!own) return null
  const session = agent?.session
  if (!session || session.header?.origin !== 'subagent') return own

  let sessions = null
  try {
    sessions = agent?.ctx?.get?.('sessions') ?? agent?.ctx?.sessions ?? null
  } catch {
    sessions = null
  }

  let current = session
  let fallback = own
  for (let depth = 0; depth < 32; depth++) {
    const header = current?.header
    if (!header || header.origin !== 'subagent') return current?.id ?? fallback
    const parentId = header.parentSession
    if (!parentId) return current?.id ?? own
    fallback = parentId
    let parent = null
    try {
      parent = sessions?.get?.(parentId) ?? null
    } catch {
      parent = null
    }
    if (!parent) return parentId
    current = parent
  }
  return fallback
}

class SessionTabs {
  constructor({ store = defaultOwnership, list = defaultTargets, open = openTarget } = {}) {
    this.store = store
    this.listTargets = list
    this.openTarget = open
    // Only for choosing a default target. Losing it after a Host reload costs
    // one fallback to the first owned tab, so it does not need persistence.
    this.lastUsed = new Map()
  }

  #key(sessionId, host, port) {
    return JSON.stringify([sessionId, host, port])
  }

  #mark(sessionId, targetId, host, port) {
    if (sessionId) this.lastUsed.set(this.#key(sessionId, host, port), targetId)
  }

  #classify(owner, sessionId) {
    if (!owner) return 'unowned'
    if (!sessionId) return 'other'
    return owner.sessionId === sessionId ? 'own' : 'foreign'
  }

  #decorate(target, owner, sessionId) {
    return { ...target, owner: this.#classify(owner, sessionId) }
  }

  #findUrlMatch(list, owners, { url, sessionId, allSessions, preferExisting }) {
    if (!preferExisting) return null
    const pages = pageTargets(list)
    const candidates = pages.filter((target) => {
      if (!sessionId || allSessions) return true
      return owners[target.id]?.sessionId === sessionId
    })
    return candidates.find((target) => target.url === url) ??
      candidates.find((target) => (target.url ?? '').startsWith(url)) ??
      null
  }

  /**
   * Resolve a target for a tool call.
   *
   * - targetId: exact selection. An unowned tab is adopted; another
   *   conversation's tab requires allSessions.
   * - url: reuse one of this conversation's tabs, or create a new tab. With
   *   allSessions, matching tabs from other conversations are candidates too.
   * - neither: this conversation's most recently used tab.
   *
   * `create:false` makes the url lookup a pure find (used by cdp_open reload).
   */
  async resolve({
    host = DEFAULTS.host,
    port = DEFAULTS.port,
    sessionId = null,
    targetId,
    url,
    allSessions = false,
    preferExisting = true,
    create = false,
  } = {}) {
    const hp = { host, port }
    let list = publicTargets(await this.listTargets(hp))
    let owners = await this.store.readAll()

    if (targetId) {
      const target = list.find((item) => item.id === targetId)
      if (!target) throw new Error(`target ${targetId} not found (it may have closed)`)
      let owner = owners[targetId] ?? null
      if (sessionId) {
        if (owner && owner.sessionId !== sessionId && !allSessions) {
          throw new Error(foreignMessage(targetId))
        }
        if (!owner) {
          const claimed = await this.store.claim(targetId, sessionId)
          owner = claimed.owner
          if (!claimed.ok && !allSessions) throw new Error(foreignMessage(targetId))
        }
        if (owner?.sessionId === sessionId) this.#mark(sessionId, targetId, host, port)
      }
      return this.#decorate(target, owner, sessionId)
    }

    if (url) {
      if (!sessionId) {
        const target = this.#findUrlMatch(list, owners, { url, sessionId: null, allSessions: true, preferExisting })
        if (target) return this.#decorate(target, owners[target.id] ?? null, null)
        if (!create) return null
        const created = await this.openTarget(url, { ...hp, preferExisting: false })
        return this.#decorate(created, null, null)
      }

      // Serialize list -> find -> create -> claim in this process so two
      // conversations opening the same URL cannot both decide it is missing.
      return withLocalLock(`browser:${host}:${port}`, async () => {
        list = publicTargets(await this.listTargets(hp))
        owners = await this.store.readAll()
        const target = this.#findUrlMatch(list, owners, { url, sessionId, allSessions, preferExisting })
        if (target) {
          let owner = owners[target.id] ?? null
          if (!owner) {
            const claimed = await this.store.claim(target.id, sessionId)
            owner = claimed.owner
            if (!claimed.ok && !allSessions) throw new Error(foreignMessage(target.id))
          }
          if (owner?.sessionId === sessionId) this.#mark(sessionId, target.id, host, port)
          return this.#decorate(target, owner, sessionId)
        }
        if (!create) return null
        const created = await this.openTarget(url, { ...hp, preferExisting: false })
        const claimed = await this.store.claim(created.id, sessionId)
        if (!claimed.ok && !allSessions) throw new Error(foreignMessage(created.id))
        if (claimed.owner?.sessionId === sessionId) this.#mark(sessionId, created.id, host, port)
        return this.#decorate(created, claimed.owner, sessionId)
      })
    }

    if (!sessionId) {
      const target = list.find((item) => item.type === 'page') ?? list[0]
      if (!target) throw new Error('no open page found — open one first or pass url')
      return this.#decorate(target, owners[target.id] ?? null, null)
    }

    const owned = list.filter((item) => item.type === 'page' && owners[item.id]?.sessionId === sessionId)
    const last = this.lastUsed.get(this.#key(sessionId, host, port))
    const target = (last && owned.find((item) => item.id === last)) || owned[0]
    if (!target) {
      throw new Error(
        'no browser tab belongs to this conversation; call cdp_open with a URL first, ' +
        'or pass targetId from cdp_status to adopt an unowned tab'
      )
    }
    this.#mark(sessionId, target.id, host, port)
    return this.#decorate(target, owners[target.id] ?? null, sessionId)
  }

  /** Targets visible to a conversation, with owner: own | unowned | foreign | other. */
  async visible({ host = DEFAULTS.host, port = DEFAULTS.port, sessionId = null, allSessions = false } = {}) {
    const [rawList, owners] = await Promise.all([
      this.listTargets({ host, port }),
      this.store.readAll(),
    ])
    const list = publicTargets(rawList)
    const visible = list.filter((target) => {
      if (!sessionId || allSessions) return true
      const owner = owners[target.id]
      return !owner || owner.sessionId === sessionId
    })
    return {
      all: list,
      owners,
      targets: visible.map((target) => this.#decorate(target, owners[target.id] ?? null, sessionId)),
    }
  }

  /**
   * Targets cdp_close may close. An explicit targetId can close an unowned tab;
   * a url search defaults to this conversation's own tabs only.
   */
  async closeCandidates({
    host = DEFAULTS.host,
    port = DEFAULTS.port,
    sessionId = null,
    targetId,
    url,
    allSessions = false,
  } = {}) {
    const [rawList, owners] = await Promise.all([
      this.listTargets({ host, port }),
      this.store.readAll(),
    ])
    const list = publicTargets(rawList)
    if (targetId) {
      const target = list.find((item) => item.id === targetId)
      if (!target) return []
      const owner = owners[targetId] ?? null
      if (sessionId && owner && owner.sessionId !== sessionId && !allSessions) {
        throw new Error(foreignMessage(targetId))
      }
      return [this.#decorate(target, owner, sessionId)]
    }
    if (!url) return []
    const needle = String(url).toLowerCase()
    const matched = list.filter(
      (item) => item.type === 'page' && (item.url ?? '').toLowerCase().includes(needle)
    )
    const selected = !sessionId || allSessions
      ? matched
      : matched.filter((item) => owners[item.id]?.sessionId === sessionId)
    return selected.map((item) => this.#decorate(item, owners[item.id] ?? null, sessionId))
  }

  /** Drop the "last used" pointer after tabs close; ownership is released separately. */
  forget(targetIds) {
    const ids = new Set(Array.isArray(targetIds) ? targetIds : [targetIds])
    for (const [key, targetId] of this.lastUsed) {
      if (ids.has(targetId)) this.lastUsed.delete(key)
    }
  }
}

export { SessionTabs, foreignMessage }
