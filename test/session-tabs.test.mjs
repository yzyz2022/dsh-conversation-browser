import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { OwnershipStore } from '../dsh/ownership.js'
import { SESSION_MARKER_URL_PREFIX } from '../dsh/session-browser.js'
import { SessionTabs, conversationIdOf } from '../dsh/session-tabs.js'

const page = (id, url) => ({
  id,
  type: 'page',
  title: id,
  url,
  webSocketDebuggerUrl: `ws://127.0.0.1:7311/devtools/page/${id}`,
})

async function fixture(initialPages = []) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-session-'))
  const store = new OwnershipStore({ file: join(dir, 'owners.json') })
  const pages = initialPages.map((item) => ({ ...item }))
  const opens = []
  let seq = 0
  const browser = {
    pages,
    opens,
    list: async () => pages.map((item) => ({ ...item })),
    open: async (url, { preferExisting }) => {
      assert.equal(preferExisting, false)
      const target = page(`new-${++seq}`, url)
      pages.push(target)
      opens.push({ url, targetId: target.id })
      return { ...target }
    },
  }
  const tabs = new SessionTabs({ store, list: browser.list, open: browser.open })
  return {
    dir, store, pages, opens, tabs, browser,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  }
}

test('two conversations opening the same URL get separate owned tabs', async (t) => {
  const f = await fixture()
  t.after(f.cleanup)

  const a = await f.tabs.resolve({ sessionId: 'session-a', url: 'http://localhost:5173/', create: true })
  const b = await f.tabs.resolve({ sessionId: 'session-b', url: 'http://localhost:5173/', create: true })
  assert.equal(a.owner, 'own')
  assert.equal(b.owner, 'own')
  assert.notEqual(a.id, b.id)
  assert.equal(f.opens.length, 2)

  const aAgain = await f.tabs.resolve({ sessionId: 'session-a', url: 'http://localhost:5173/', create: true })
  assert.equal(aAgain.id, a.id)
  assert.equal(f.opens.length, 2)

  assert.equal((await f.tabs.resolve({ sessionId: 'session-a' })).id, a.id)
  assert.equal((await f.tabs.resolve({ sessionId: 'session-b' })).id, b.id)

  const owners = await f.store.readAll()
  assert.equal(owners[a.id].sessionId, 'session-a')
  assert.equal(owners[b.id].sessionId, 'session-b')
})

test('an unowned tab is not reused by URL until it is explicitly adopted', async (t) => {
  const f = await fixture([page('human', 'http://localhost:5173/')])
  t.after(f.cleanup)

  const opened = await f.tabs.resolve({ sessionId: 'session-a', url: 'http://localhost:5173/', create: true })
  assert.notEqual(opened.id, 'human')
  assert.equal(opened.owner, 'own')
  assert.equal(f.pages.length, 2)

  const visible = await f.tabs.visible({ sessionId: 'session-a' })
  assert.deepEqual(visible.targets.map((target) => [target.id, target.owner]), [
    ['human', 'unowned'],
    [opened.id, 'own'],
  ])

  const adopted = await f.tabs.resolve({ sessionId: 'session-a', targetId: 'human' })
  assert.equal(adopted.id, 'human')
  assert.equal(adopted.owner, 'own')
  assert.equal((await f.store.ownerOf('human')).sessionId, 'session-a')
})

test("another conversation's target needs allSessions", async (t) => {
  const f = await fixture()
  t.after(f.cleanup)

  const owned = await f.tabs.resolve({ sessionId: 'session-a', url: 'http://localhost:5173/', create: true })
  await assert.rejects(
    () => f.tabs.resolve({ sessionId: 'session-b', targetId: owned.id }),
    /belongs to another conversation/
  )

  const borrowed = await f.tabs.resolve({
    sessionId: 'session-b', targetId: owned.id, allSessions: true,
  })
  assert.equal(borrowed.id, owned.id)
  assert.equal(borrowed.owner, 'foreign')
  assert.equal((await f.store.ownerOf(owned.id)).sessionId, 'session-a')

  // A borrowed tab never becomes B's default or makes B able to claim it.
  await assert.rejects(() => f.tabs.resolve({ sessionId: 'session-b' }), /no browser tab belongs/)
})

test('status hides foreign tabs and cdp_close is conversation-scoped', async (t) => {
  const f = await fixture()
  t.after(f.cleanup)

  const a = await f.tabs.resolve({ sessionId: 'session-a', url: 'http://localhost:5173/a', create: true })
  const b = await f.tabs.resolve({ sessionId: 'session-b', url: 'http://localhost:5173/b', create: true })
  const human = page('human', 'http://localhost:5173/human')
  f.pages.push(human)

  const visibleA = await f.tabs.visible({ sessionId: 'session-a' })
  assert.deepEqual(visibleA.targets.map((target) => target.id).sort(), ['human', a.id].sort())
  assert.equal(visibleA.all.length, 3)

  const all = await f.tabs.visible({ sessionId: 'session-a', allSessions: true })
  assert.equal(all.targets.length, 3)
  assert.equal(all.targets.find((target) => target.id === b.id).owner, 'foreign')

  const ownUrlMatches = await f.tabs.closeCandidates({
    sessionId: 'session-a', url: 'localhost:5173',
  })
  assert.deepEqual(ownUrlMatches.map((target) => target.id), [a.id])

  const allUrlMatches = await f.tabs.closeCandidates({
    sessionId: 'session-a', url: 'localhost:5173', allSessions: true,
  })
  assert.deepEqual(allUrlMatches.map((target) => target.id).sort(), [a.id, b.id, 'human'].sort())

  await assert.rejects(
    () => f.tabs.closeCandidates({ sessionId: 'session-a', targetId: b.id }),
    /belongs to another conversation/
  )
  assert.equal((await f.tabs.closeCandidates({ sessionId: 'session-a', targetId: 'human' }))[0].id, 'human')
})

test('the last used own tab is the default, even when another tab is newer', async (t) => {
  const f = await fixture()
  t.after(f.cleanup)

  const first = await f.tabs.resolve({ sessionId: 'session-a', url: 'http://localhost:5173/one', create: true })
  const second = await f.tabs.resolve({ sessionId: 'session-a', url: 'http://localhost:5173/two', create: true })
  await f.tabs.resolve({ sessionId: 'session-a', targetId: first.id })
  assert.equal((await f.tabs.resolve({ sessionId: 'session-a' })).id, first.id)
  await f.tabs.resolve({ sessionId: 'session-a', targetId: second.id })
  assert.equal((await f.tabs.resolve({ sessionId: 'session-a' })).id, second.id)
})

test('the internal conversation marker tab is hidden from every tool path', async (t) => {
  const f = await fixture([page('marker', SESSION_MARKER_URL_PREFIX + 'abc')])
  t.after(f.cleanup)

  const visible = await f.tabs.visible({ sessionId: 'session-a' })
  assert.deepEqual(visible.targets, [])
  assert.deepEqual(visible.all, [])
  await assert.rejects(
    () => f.tabs.resolve({ sessionId: 'session-a', targetId: 'marker' }),
    /not found/
  )
  assert.deepEqual(
    await f.tabs.closeCandidates({ sessionId: 'session-a', targetId: 'marker' }),
    []
  )
})

test('ownership survives store reloads and concurrent claims are atomic', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-owners-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'owners.json')
  const one = new OwnershipStore({ file })
  const two = new OwnershipStore({ file })

  const claims = await Promise.all(Array.from({ length: 24 }, (_, index) =>
    (index % 2 ? one : two).claim(`target-${index}`, `session-${index}`)
  ))
  assert.ok(claims.every((claim) => claim.ok))
  assert.equal(Object.keys(await one.readAll()).length, 24)
  assert.equal((await two.ownerOf('target-0')).sessionId, 'session-0')

  const competing = await Promise.all([
    one.claim('shared-target', 'session-a'),
    two.claim('shared-target', 'session-b'),
  ])
  assert.equal(competing.filter((claim) => claim.ok).length, 1)
  assert.equal(competing.filter((claim) => !claim.ok).length, 1)

  assert.equal(await one.release(['target-0', 'target-1']), 2)
  assert.equal(await two.ownerOf('target-0'), null)
  assert.equal((await two.readAll())['target-2'].sessionId, 'session-2')
})

test('subagents resolve to their top-level conversation, side threads stay separate', () => {
  const root = { id: 'root', header: { id: 'root' } }
  const child = { id: 'child', header: { id: 'child', origin: 'subagent', parentSession: 'root' } }
  const grandchild = {
    id: 'grandchild',
    header: { id: 'grandchild', origin: 'subagent', parentSession: 'child' },
  }
  const side = { id: 'side', header: { id: 'side', origin: 'side', parentSession: 'root' } }
  const sideChild = {
    id: 'side-child',
    header: { id: 'side-child', origin: 'subagent', parentSession: 'side' },
  }
  const sessions = new Map([root, child, grandchild, side, sideChild].map((item) => [item.id, item]))
  const execFor = (agent) => ({
    agent: {
      ...agent,
      session: agent,
      ctx: { get: (name) => (name === 'sessions' ? { get: (id) => sessions.get(id) } : undefined) },
    },
  })

  assert.equal(conversationIdOf(execFor(root)), 'root')
  assert.equal(conversationIdOf(execFor(child)), 'root')
  assert.equal(conversationIdOf(execFor(grandchild)), 'root')
  assert.equal(conversationIdOf(execFor(side)), 'side')
  assert.equal(conversationIdOf(execFor(sideChild)), 'side')

  // Without the session service the child still avoids creating a separate
  // ownership pool by naming its direct parent.
  assert.equal(conversationIdOf({ agent: { id: 'child', session: child } }), 'root')
  assert.equal(conversationIdOf({ agent: { id: 'plain' } }), 'plain')
})
