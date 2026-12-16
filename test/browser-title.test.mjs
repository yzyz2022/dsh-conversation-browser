import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createBrowserTitleSync,
  normalizeBrowserTitle,
  readConversationTitle,
} from '../dsh/browser-title.js'
import {
  sessionBrowserMarker,
  sessionBrowserPortFile,
  sessionBrowserProfileDir,
} from '../dsh/session-browser.js'

test('conversation titles prefer the live fold and fall back to the query', async () => {
  const session = { id: 'session-a' }
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'session-a' ? session : undefined) }
      if (name === 'sessionTitle') {
        return { get: (value) => (value === session ? { title: '  Live\n title  ' } : undefined) }
      }
      if (name === 'sessionQuery') return { readTitle: async () => ({ title: 'Stored title' }) }
      return undefined
    },
  }

  assert.equal(await readConversationTitle(ctx, 'session-a'), 'Live title')
  assert.equal(await readConversationTitle(ctx, 'session-b'), 'Stored title')
  assert.equal(normalizeBrowserTitle('  A\n\t B  '), 'A B')
  assert.equal(normalizeBrowserTitle('   '), null)
})

test('title sync updates the marker tab and follows conversation title events', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-browser-title-'))
  const previous = process.env.DSH_CDP_STATE_DIR
  process.env.DSH_CDP_STATE_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_CDP_STATE_DIR
    else process.env.DSH_CDP_STATE_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })

  await mkdir(sessionBrowserProfileDir('session-a'), { recursive: true })
  await writeFile(sessionBrowserPortFile('session-a'), '4768')

  const marker = {
    id: 'marker-1',
    type: 'page',
    url: sessionBrowserMarker('session-a', 'Initial title'),
    title: 'DSH-CDP',
  }
  const calls = []
  let handler
  let resolveRename
  const renamed = new Promise((resolve) => { resolveRename = resolve })
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: () => undefined }
      if (name === 'sessionQuery') return { readTitle: async () => ({ title: 'Stored title' }) }
      return undefined
    },
    on(event, callback) {
      assert.equal(event, 'session/event')
      handler = callback
      return () => { handler = undefined }
    },
  }
  const titleSync = createBrowserTitleSync(ctx, {
    listTargets: async () => [marker],
    setTitle: async (target, title) => {
      marker.title = title
      calls.push([target.id, title])
      if (title === 'Renamed title') resolveRename(title)
    },
  })

  assert.equal((await titleSync.sync('session-a')).updated, true)
  assert.deepEqual(calls, [['marker-1', 'Stored title']])
  assert.equal((await titleSync.sync('session-a')).reason, 'unchanged')

  titleSync.attach()
  handler({ id: 'session-a' }, { type: 'agent/status', data: {} })
  handler({ id: 'session-a' }, { type: 'session/title', data: { title: 'Renamed title' } })
  assert.equal(await renamed, 'Renamed title')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(calls.at(-1), ['marker-1', 'Renamed title'])
})
