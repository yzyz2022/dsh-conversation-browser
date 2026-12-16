import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CdpErrorLog, ERROR_LOG_FORMAT, clipText } from '../dsh/error-log.js'

const HOUR = 60 * 60 * 1000
const T0 = Date.parse('2026-12-16T00:00:00.000Z')

async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-cdp-error-log-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  let now = options.now ?? T0
  const log = new CdpErrorLog({
    directory,
    now: () => now,
    pluginVersion: '9.9.9-test',
    ...(options.maxChars ? { maxChars: options.maxChars } : {}),
  })
  return {
    directory,
    log,
    advance(ms) { now += ms },
    setNow(ms) { now = ms },
    files() {
      return readdirSync(directory).filter((name) => name.endsWith('.json')).sort()
    },
    read(name = this.files().at(-1)) {
      return JSON.parse(readFileSync(join(directory, name), 'utf8'))
    },
  }
}

let seq = 0
const event = (type, data) => ({ type, seq: ++seq, time: T0 + seq * 1000, data })
const sessionOf = (id = 'session-a', events = []) => ({
  id,
  events,
  snapshotEvents() { return [...this.events] },
  append(next) { this.events.push(next); return next },
})

function addStep(session, { callId, name, argument = {}, isError = false, resultText = '' }) {
  session.append(event('user/message', {
    role: 'user',
    content: [{ type: 'text', text: '请帮我看一下页面' }],
    source: { kind: 'user' },
  }))
  session.append(event('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: `思考 ${callId}` },
        { type: 'text', text: `调用 ${name}` },
        { type: 'tool-call', id: callId, name, arguments: JSON.stringify(argument) },
      ],
    },
  }))
  session.append(event('tool/call', {
    turn: 1, step: 1, callId, name, arguments: JSON.stringify(argument),
  }))
  const result = session.append(event('tool/result', {
    turn: 1,
    step: 1,
    message: {
      role: 'tool',
      source: { kind: 'tool', callId },
      toolCallId: callId,
      content: [{ type: 'text', text: resultText }],
      isError,
    },
    ...(isError ? { error: { name: 'Error', code: 'CDP_TEST' } } : {}),
  }))
  return result
}

test('records a failed CDP call with the before thought and captures the next thought', async (t) => {
  const f = await fixture(t)
  const session = sessionOf()
  session.append(event('session/title', { title: '调试页面' }))
  const result = addStep(session, {
    callId: 'call-1', name: 'cdp_eval', argument: { expression: 'missing()' },
    isError: true, resultText: 'Error: missing is not defined',
  })
  f.log.observe(session, result)

  assert.equal(f.files().length, 1)
  const first = f.read()
  assert.equal(first.format, ERROR_LOG_FORMAT)
  assert.equal(first.version, 1)
  assert.equal(first.plugin.version, '9.9.9-test')
  assert.equal(first.errors.length, 1)
  const record = first.errors[0]
  assert.equal(record.failureKind, 'tool-error')
  assert.equal(record.tool.name, 'cdp_eval')
  assert.deepEqual(record.tool.arguments, { expression: 'missing()' })
  assert.equal(record.error.code, 'CDP_TEST')
  assert.match(record.message, /missing is not defined/u)
  assert.equal(record.session.title, '调试页面')
  assert.equal(record.userRequest.text, '请帮我看一下页面')
  assert.equal(record.thoughtBefore.status, 'captured')
  assert.equal(record.thoughtBefore.reasoning, '思考 call-1')
  assert.equal(record.thoughtBefore.text, '调用 cdp_eval')
  assert.deepEqual(record.thoughtBefore.toolCalls, [{ name: 'cdp_eval', id: 'call-1' }])
  assert.equal(record.thoughtAfter.status, 'pending')

  const after = session.append(event('assistant/message', {
    turn: 1,
    step: 2,
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: '看到报错了，检查一下函数名' },
        { type: 'text', text: '我换一个表达式再试' },
        { type: 'tool-call', id: 'call-2', name: 'cdp_eval', arguments: '{}' },
      ],
    },
  }))
  f.log.observe(session, after)
  const updated = f.read()
  assert.equal(updated.errors.length, 1)
  assert.equal(updated.errors[0].thoughtAfter.status, 'captured')
  assert.equal(updated.errors[0].thoughtAfter.reasoning, '看到报错了，检查一下函数名')
  assert.equal(updated.errors[0].thoughtAfter.text, '我换一个表达式再试')
  assert.deepEqual(updated.errors[0].thoughtAfter.toolCalls, [{ name: 'cdp_eval', id: 'call-2' }])

  // A later assistant message must not replace the first after-thought.
  const later = session.append(event('assistant/message', {
    turn: 1, step: 3, message: { role: 'assistant', content: [{ type: 'reasoning', text: '更晚的思考' }] },
  }))
  f.log.observe(session, later)
  assert.equal(f.read().errors[0].thoughtAfter.reasoning, '看到报错了，检查一下函数名')
})

test('groups errors within 24 hours and starts a new incident after the window', async (t) => {
  const f = await fixture(t)
  const session = sessionOf()
  const first = addStep(session, {
    callId: 'call-a', name: 'cdp_eval', isError: true, resultText: 'Error: a',
  })
  f.log.observe(session, first)

  f.advance(23 * HOUR)
  const second = addStep(session, {
    callId: 'call-b', name: 'cdp_eval', isError: true, resultText: 'Error: b',
  })
  f.log.observe(session, second)
  assert.equal(f.files().length, 1)
  assert.equal(f.read().errors.length, 2)

  f.advance(1 * HOUR + 1)
  const third = addStep(session, {
    callId: 'call-c', name: 'cdp_eval', isError: true, resultText: 'Error: c',
  })
  f.log.observe(session, third)
  assert.equal(f.files().length, 2)
  const current = f.read()
  assert.equal(current.errors.length, 1)
  assert.equal(current.errors[0].tool.callId, 'call-c')
  assert.ok(Date.parse(current.startedAt) > Date.parse(f.read(f.files()[0]).startedAt))
})

test('logs non-thrown cdp_batch failures but not successful calls or assertion failures', async (t) => {
  const f = await fixture(t)
  const session = sessionOf()
  const batchFailure = addStep(session, {
    callId: 'call-batch', name: 'cdp_batch',
    argument: { steps: [{ op: 'click', selector: '#missing' }] },
    resultText: JSON.stringify({
      ok: false, failedAt: 0, error: 'no element matches #missing', results: [],
    }),
  })
  f.log.observe(session, batchFailure)
  assert.equal(f.read().errors.length, 1)
  assert.equal(f.read().errors[0].failureKind, 'batch-step-failure')
  assert.equal(f.read().errors[0].message, 'no element matches #missing')

  const success = addStep(session, {
    callId: 'call-ok', name: 'cdp_status', resultText: '{"ready":true,"targets":[]}',
  })
  f.log.observe(session, success)
  assert.equal(f.read().errors.length, 1)

  const assertFailure = addStep(session, {
    callId: 'call-assert', name: 'cdp_assert',
    resultText: JSON.stringify({ passed: 0, failed: 1, total: 1, results: [] }),
  })
  f.log.observe(session, assertFailure)
  assert.equal(f.read().errors.length, 1)

  const otherError = addStep(session, {
    callId: 'call-other', name: 'read', isError: true, resultText: 'Error: not found',
  })
  f.log.observe(session, otherError)
  assert.equal(f.read().errors.length, 1)
})

test('a turn that ends without another assistant message marks the after thought unavailable', async (t) => {
  const f = await fixture(t)
  const session = sessionOf()
  const error = addStep(session, {
    callId: 'call-end', name: 'cdp_start', resultText: JSON.stringify({
      running: false, port: null, started: true, error: 'launcher exited with code 1',
    }),
  })
  f.log.observe(session, error)
  const record = f.read().errors[0]
  assert.equal(record.failureKind, 'browser-start-failure')
  assert.equal(record.thoughtAfter.status, 'pending')

  const end = session.append(event('turn/end', { turn: 1, reason: { kind: 'completed' } }))
  f.log.observe(session, end)
  assert.equal(f.read().errors[0].thoughtAfter.status, 'unavailable')
  assert.match(f.read().errors[0].thoughtAfter.reason, /turn ended/u)
})

test('clips long reasoning and never writes outside the configured directory', async (t) => {
  const f = await fixture(t, { maxChars: 80 })
  const session = sessionOf()
  session.append(event('user/message', {
    role: 'user', content: [{ type: 'text', text: 'u'.repeat(300) }], source: { kind: 'user' },
  }))
  session.append(event('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      content: [
        { type: 'reasoning', text: 'r'.repeat(300) },
        { type: 'tool-call', id: 'call-long', name: 'cdp_eval', arguments: JSON.stringify({ expression: 'x'.repeat(300) }) },
      ],
    },
  }))
  session.append(event('tool/call', {
    turn: 1, step: 1, callId: 'call-long', name: 'cdp_eval',
    arguments: JSON.stringify({ expression: 'x'.repeat(300) }),
  }))
  const result = session.append(event('tool/result', {
    turn: 1, step: 1,
    message: {
      role: 'tool', source: { kind: 'tool', callId: 'call-long' }, toolCallId: 'call-long',
      content: [{ type: 'text', text: 'Error: ' + 'e'.repeat(300) }], isError: true,
    },
  }))
  f.log.observe(session, result)
  const record = f.read().errors[0]
  assert.match(record.thoughtBefore.reasoning, /truncated/u)
  assert.match(record.message, /truncated/u)
  assert.equal(record.tool.argumentsTruncated, true)
  assert.match(record.userRequest.text, /truncated/u)
  assert.deepEqual(f.files(), f.files().filter((name) => name.startsWith('incident-')))
  assert.equal(clipText('short', 80), 'short')
})
