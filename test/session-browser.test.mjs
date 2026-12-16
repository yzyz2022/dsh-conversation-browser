import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  SESSION_MARKER_URL_PREFIX,
  SESSION_PORT_END,
  SESSION_PORT_START,
  isSessionBrowserMarkerFor,
  isSessionMarkerUrl,
  readSessionBrowserPort,
  sessionBrowserEnvironment,
  sessionBrowserMarker,
  sessionBrowserPortFile,
  sessionBrowserProfileDir,
  sessionBrowserStatus,
  sessionBrowserToken,
  sessionPortCandidates,
  verifySessionBrowser,
} from '../dsh/session-browser.js'

const serve = (routes) => new Promise((resolve) => {
  const server = createServer((req, res) => {
    const handler = routes[req.url?.split('?')[0]]
    if (!handler) {
      res.writeHead(404)
      res.end()
      return
    }
    const body = JSON.stringify(handler())
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address()
    resolve({
      port,
      close: () => new Promise((done) => server.close(() => done())),
    })
  })
})

test('conversation browser identity is deterministic and isolated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-session-browser-'))
  const previous = process.env.DSH_CDP_STATE_DIR
  process.env.DSH_CDP_STATE_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_CDP_STATE_DIR
    else process.env.DSH_CDP_STATE_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })

  const one = sessionBrowserToken('session-a')
  const two = sessionBrowserToken('session-b')
  assert.equal(one.length, 24)
  assert.notEqual(one, two)
  assert.equal(sessionBrowserToken('session-a'), one)
  assert.equal(sessionBrowserProfileDir('session-a'), join(dir, 'profiles', one))
  assert.equal(sessionBrowserMarker('session-a'), SESSION_MARKER_URL_PREFIX + one)
  assert.ok(isSessionMarkerUrl(sessionBrowserMarker('session-a')))
  assert.ok(!isSessionMarkerUrl('http://localhost:5173/'))

  const titled = sessionBrowserMarker('session-a', 'C# 标题')
  assert.equal(
    titled,
    `data:text/html,<title>${encodeURIComponent('C# 标题')}</title>#${one}`
  )
  assert.ok(isSessionMarkerUrl(titled))
  assert.ok(isSessionBrowserMarkerFor(titled, 'session-a'))
  assert.ok(!isSessionBrowserMarkerFor(titled, 'session-b'))

  const html = sessionBrowserMarker('session-a', 'A & </title><script>x</script>')
  const decodedHtml = decodeURIComponent(html.slice('data:text/html,'.length).split('#')[0])
  assert.equal(
    decodedHtml,
    '<title>A &amp; &lt;/title&gt;&lt;script&gt;x&lt;/script&gt;</title>'
  )
  assert.ok(isSessionBrowserMarkerFor(html, 'session-a'))

  const candidates = sessionPortCandidates('session-a')
  assert.equal(candidates.length, SESSION_PORT_END - SESSION_PORT_START + 1)
  assert.equal(new Set(candidates).size, candidates.length)
  assert.ok(candidates.every((port) => port >= SESSION_PORT_START && port <= SESSION_PORT_END))
  assert.deepEqual(sessionPortCandidates('session-a'), candidates)

  const env = sessionBrowserEnvironment('session-a')
  assert.equal(env.DSH_CDP_DEDICATED, '1')
  assert.equal(env.DSH_CDP_PROFILE, sessionBrowserProfileDir('session-a'))
  assert.equal(env.DSH_CDP_START_URL, sessionBrowserMarker('session-a'))
  assert.equal(
    sessionBrowserEnvironment('session-a', 'C# 标题').DSH_CDP_START_URL,
    titled
  )
})

test('port file and marker verification drive per-conversation status', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-session-browser-'))
  const previous = process.env.DSH_CDP_STATE_DIR
  process.env.DSH_CDP_STATE_DIR = dir
  t.after(async () => {
    if (previous === undefined) delete process.env.DSH_CDP_STATE_DIR
    else process.env.DSH_CDP_STATE_DIR = previous
    await rm(dir, { recursive: true, force: true })
  })

  const marker = sessionBrowserMarker('session-a', 'C# 标题')
  const browser = await serve({
    '/json/list': () => [{ type: 'page', url: marker }],
    '/json/version': () => ({ Browser: 'Chrome/Test' }),
  })
  t.after(browser.close)

  await mkdir(sessionBrowserProfileDir('session-a'), { recursive: true })
  await writeFile(sessionBrowserPortFile('session-a'), String(browser.port))
  assert.equal(readSessionBrowserPort('session-a'), browser.port)
  assert.equal(readSessionBrowserPort('session-b'), null)

  assert.equal(await verifySessionBrowser('session-a', { port: browser.port }), true)
  assert.equal(await verifySessionBrowser('session-b', { port: browser.port }), false)
  assert.deepEqual(await sessionBrowserStatus('session-a'), {
    running: true,
    port: browser.port,
    browser: 'Chrome/Test',
  })
  assert.deepEqual(await sessionBrowserStatus('session-b'), { running: false, port: null })
})
