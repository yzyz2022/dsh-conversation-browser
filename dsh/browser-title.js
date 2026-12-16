// Give the dedicated browser's default (marker) tab the conversation's title.
//
// A browser window's title is the active tab's document.title. The marker tab
// is the default tab, so writing the conversation title into it makes the
// window title follow the conversation instead of the generic "DSH-CDP" title.
// The title is written into the marker URL at launch and updated over CDP when
// the conversation is renamed or its generated title changes.
import { targets, withPageTarget } from './cdp.js'
import { isSessionBrowserMarkerFor, readSessionBrowserPort } from './session-browser.js'

/** One-line browser title; an empty title leaves the marker's own title alone. */
export function normalizeBrowserTitle(title) {
  if (typeof title !== 'string') return null
  const clean = title.toWellFormed().replace(/[\u0000-\u001f\u007f]+/gu, ' ').replace(/\s+/gu, ' ').trim()
  return clean || null
}

/** Read one optional Host service without making it a hard dependency. */
function serviceOf(ctx, name) {
  try {
    const direct = ctx?.[name]
    if (direct) return direct
  } catch {
    // A narrowed context may throw for a service it does not expose.
  }
  try {
    return ctx?.get?.(name)
  } catch {
    return undefined
  }
}

/**
 * The conversation title as DSH currently displays it. Prefer the live session
 * title fold, then fall back to the unified (possibly persisted) query.
 */
export async function readConversationTitle(ctx, sessionId) {
  if (!sessionId) return null
  try {
    const session = serviceOf(ctx, 'sessions')?.get?.(sessionId)
    if (session) {
      const live = normalizeBrowserTitle(serviceOf(ctx, 'sessionTitle')?.get?.(session)?.title)
      if (live) return live
    }
  } catch {
    // Fall through to the query service.
  }
  try {
    const query = serviceOf(ctx, 'sessionQuery')
    if (typeof query?.readTitle === 'function') {
      const stored = normalizeBrowserTitle((await query.readTitle(sessionId))?.title)
      if (stored) return stored
    }
  } catch {
    // No title is not an error: the marker keeps its default title.
  }
  return null
}

async function setMarkerDocumentTitle(target, title, { host, port }) {
  return withPageTarget(
    target,
    (page) => page.evaluate(
      `document.title = ${JSON.stringify(title)}; document.title`,
      { awaitPromise: false }
    ),
    { host, port, settleMs: 0 }
  )
}

/**
 * Update the marker tab's title, if this conversation's browser is running.
 * Errors are deliberately ignored by sync(): a title refresh must never make a
 * browser tool fail.
 */
export async function setSessionBrowserTitle(sessionId, title, {
  host = '127.0.0.1',
  listTargets = targets,
  setTitle = setMarkerDocumentTitle,
} = {}) {
  const normalized = normalizeBrowserTitle(title)
  if (!sessionId || !normalized) return { updated: false, reason: 'no title' }
  const port = readSessionBrowserPort(sessionId)
  if (!port) return { updated: false, reason: 'no browser' }

  const list = await listTargets({ host, port })
  const target = Array.isArray(list)
    ? list.find((item) => item?.type === 'page' && isSessionBrowserMarkerFor(item.url, sessionId))
    : null
  if (!target) return { updated: false, reason: 'no marker tab' }
  if (normalizeBrowserTitle(target.title) === normalized) {
    return { updated: false, reason: 'unchanged', title: normalized, targetId: target.id }
  }
  await setTitle(target, normalized, { host, port })
  return { updated: true, title: normalized, targetId: target.id }
}

/**
 * Bind title refresh to the plugin. `sync` reads the title when the caller does
 * not have one; `attach` subscribes to durable session events so a rename or a
 * generated title updates a running browser immediately.
 */
export function createBrowserTitleSync(ctx, options = {}) {
  const { host = '127.0.0.1', listTargets = targets, setTitle = setMarkerDocumentTitle } = options
  // Serialize refreshes per conversation so a slower, older update cannot
  // overwrite a newer title.
  const queues = new Map()

  function sync(sessionId, title) {
    const key = String(sessionId ?? '')
    const previous = queues.get(key) ?? Promise.resolve()
    const run = previous.then(async () => {
      try {
        const value = normalizeBrowserTitle(title) ?? await readConversationTitle(ctx, sessionId)
        if (!value) return { updated: false, reason: 'no title' }
        return await setSessionBrowserTitle(sessionId, value, { host, listTargets, setTitle })
      } catch (err) {
        return { updated: false, error: err?.message ?? String(err) }
      }
    })
    const settled = run.then(() => undefined, () => undefined)
    queues.set(key, settled)
    settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key)
    })
    return run
  }

  function attach() {
    if (typeof ctx?.on !== 'function') return undefined
    return ctx.on('session/event', (session, event) => {
      if (event?.type !== 'session/title' || !session?.id) return
      void sync(session.id, event.data?.title)
    })
  }

  return {
    read: (sessionId) => readConversationTitle(ctx, sessionId),
    sync,
    attach,
  }
}
