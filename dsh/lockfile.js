// Small async mutexes shared by the CDP tools.
//
// The browser is one process shared by every DSH conversation (and possibly
// several DSH hosts). Two tools in the same host are serialized in memory; the
// directory lock additionally serializes them with other hosts using the same
// browser profile. Directory creation is atomic, so no native module or
// dependency is needed.
import { mkdir, rm, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

const localQueues = new Map()

/** Serialize async work inside this process, keyed by an arbitrary string. */
export async function withLocalLock(key, fn) {
  const previous = localQueues.get(key) ?? Promise.resolve()
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const tail = previous.then(() => gate, () => gate)
  localQueues.set(key, tail)
  try {
    await previous.catch(() => {})
    return await fn()
  } finally {
    release()
    if (localQueues.get(key) === tail) localQueues.delete(key)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Run `fn` while holding a directory lock, serialized both inside this process
 * and against other processes. A lock left behind by a crashed process is
 * removed once it is older than `staleMs`.
 */
export async function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 8000, pollMs = 25 } = {}) {
  return withLocalLock(lockPath, async () => {
    await mkdir(dirname(lockPath), { recursive: true })
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        await mkdir(lockPath)
        break
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err
        try {
          const info = await stat(lockPath)
          if (Date.now() - info.mtimeMs > staleMs) {
            await rm(lockPath, { recursive: true, force: true })
            continue
          }
        } catch {
          // The holder released it between mkdir and stat; try again.
        }
        if (Date.now() >= deadline) {
          throw new Error(`timed out waiting for the browser lock at ${lockPath}`)
        }
        await sleep(pollMs)
      }
    }
    try {
      return await fn()
    } finally {
      await rm(lockPath, { recursive: true, force: true }).catch(() => {})
    }
  })
}
