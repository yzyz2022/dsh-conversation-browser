import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { withFileLock, withLocalLock } from '../dsh/lockfile.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('local locks serialize asynchronous work and release after errors', async () => {
  let active = 0
  let max = 0
  const order = []
  await Promise.all(Array.from({ length: 5 }, (_, index) => withLocalLock('same-key', async () => {
    active++
    max = Math.max(max, active)
    order.push(index)
    await sleep(10)
    active--
  })))
  assert.equal(max, 1)
  assert.equal(order.length, 5)

  await assert.rejects(() => withLocalLock('same-key', async () => { throw new Error('boom') }), /boom/)
  assert.equal(await withLocalLock('same-key', async () => 'after-error'), 'after-error')
})

test('file locks serialize and leave no directory behind', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-lock-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const lockPath = join(dir, 'state.lock')
  let active = 0
  let max = 0
  await Promise.all(Array.from({ length: 4 }, () => withFileLock(lockPath, async () => {
    active++
    max = Math.max(max, active)
    await sleep(15)
    active--
  })))
  assert.equal(max, 1)
  await assert.rejects(() => stat(lockPath))
})

test('an abandoned lock is cleared after its stale timeout', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cdp-lock-stale-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const lockPath = join(dir, 'state.lock')
  await mkdir(lockPath)
  const old = new Date(Date.now() - 60_000)
  await utimes(lockPath, old, old)

  const value = await withFileLock(lockPath, async () => 'fresh', { staleMs: 100, timeoutMs: 1000 })
  assert.equal(value, 'fresh')
  await assert.rejects(() => stat(lockPath))
})
