// Local, AI-readable incident logs for failed CDP tool calls.
//
// A cdp_* tool error is recorded in the plugin's `cdp-errors/` folder together
// with the failing call, its result, the assistant step that issued it
// (thoughtBefore), and the next assistant step in the same turn
// (thoughtAfter). Errors that arrive within 24 hours of the incident's first
// error are kept in one file, so one file can be handed to an AI as a single
// investigation. Nothing here throws into the tool path: a logging failure must
// never break or change a tool result.
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readSessionBrowserPort } from './session-browser.js'

export const ERROR_LOG_WINDOW_MS = 24 * 60 * 60 * 1000
export const ERROR_LOG_FORMAT = 'dsh-cdp-error-incident'
export const DEFAULT_MAX_CHARS = 40_000
const LOCK_TIMEOUT_MS = 2_000
const LOCK_STALE_MS = 15_000

const pluginRoot = fileURLToPath(new URL('../', import.meta.url))
const DEFAULT_DIRECTORY = join(pluginRoot, 'cdp-errors')

/** Root for generated incident files. Tests and special setups can override it. */
export function errorLogDirectory() {
  const fromEnv = process.env.DSH_CDP_ERROR_DIR
  return typeof fromEnv === 'string' && fromEnv.trim() ? fromEnv.trim() : DEFAULT_DIRECTORY
}

function readPluginVersion() {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))?.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

const iso = (ms) => new Date(ms).toISOString()

const textOfBlocks = (content, type = 'text') => {
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === type && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n\n')
}

/** Clip a long string but leave a visible marker so the AI knows it was clipped. */
export function clipText(value, maxChars = DEFAULT_MAX_CHARS) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value)
  if (!Number.isFinite(maxChars) || maxChars <= 0 || text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} chars; original ${text.length} chars]`
}

function clipJson(value, maxChars) {
  let json
  try {
    json = JSON.stringify(value)
  } catch {
    return { value: clipText(String(value), maxChars), truncated: false }
  }
  if (json === undefined) return { value: null, truncated: false }
  if (json.length <= maxChars) return { value, truncated: false }
  return {
    value: {
      _truncated: true,
      originalChars: json.length,
      json: `${json.slice(0, maxChars)}…`,
    },
    truncated: true,
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** One model step as plain text: its hidden reasoning plus its visible answer. */
export function assistantSpeech(message) {
  const content = Array.isArray(message?.content) ? message.content : []
  return {
    reasoning: textOfBlocks(content, 'reasoning'),
    text: textOfBlocks(content, 'text'),
    toolCalls: content
      .filter((block) => block?.type === 'tool-call')
      .map((block) => ({ name: block.name ?? null, id: block.id ?? null })),
  }
}

function speechPart(event, maxChars) {
  const speech = assistantSpeech(event?.data?.message)
  const part = {
    seq: event?.seq ?? null,
    time: Number.isFinite(event?.time) ? iso(event.time) : null,
    turn: event?.data?.turn ?? null,
    step: event?.data?.step ?? null,
    reasoning: clipText(speech.reasoning, maxChars) || null,
    text: clipText(speech.text, maxChars) || null,
    toolCalls: speech.toolCalls,
  }
  return part
}

/** Find the assistant step that produced `callId`, and the tool/call record. */
function locateCall(events, callId) {
  let call = null
  let assistant = null
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'tool/call' && event.data?.callId === callId) {
      call = event
      continue
    }
    if (event?.type === 'assistant/message' && !assistant) {
      const blocks = Array.isArray(event.data?.message?.content) ? event.data.message.content : []
      if (blocks.some((block) => block?.type === 'tool-call' && block.id === callId)) assistant = event
    }
    if (call && assistant) break
  }
  return { call, assistant }
}

function latestUserRequest(events, maxChars) {
  let fallback = null
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type !== 'user/message') continue
    const text = textOfBlocks(event.data?.content, 'text')
    if (!text) continue
    const source = event.data?.source?.kind
    const record = {
      seq: event.seq ?? null,
      time: Number.isFinite(event.time) ? iso(event.time) : null,
      text: clipText(text, maxChars),
      source: source ?? null,
    }
    if (source === 'user' || source === undefined || source === null) return record
    if (!fallback) fallback = record
  }
  return fallback
}

function sessionTitle(events) {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event?.type === 'session/title' && typeof event.data?.title === 'string') return event.data.title
  }
  return null
}

/**
 * Decide whether a tool result is a failure worth logging. Thrown tool errors
 * set isError; cdp_batch and cdp_start also report ordinary failures in their
 * JSON value without throwing, so those are included too.
 */
export function cdpFailureOf(toolName, message, event, maxChars = DEFAULT_MAX_CHARS) {
  const text = textOfBlocks(message?.content, 'text')
  const parsed = parseJson(text)
  const isError = message?.isError === true

  if (isError) {
    return {
      failureKind: 'tool-error',
      message: clipText(text || event?.data?.error?.reason || 'CDP tool error', maxChars),
      parsed,
      text,
    }
  }
  if (toolName === 'cdp_batch' && parsed && parsed.ok === false) {
    return {
      failureKind: 'batch-step-failure',
      message: clipText(parsed.error || 'cdp_batch step failed', maxChars),
      parsed,
      text,
    }
  }
  if (toolName === 'cdp_start' && parsed && parsed.running === false && parsed.starting !== true) {
    return {
      failureKind: 'browser-start-failure',
      message: clipText(parsed.error || parsed.note || 'CDP browser did not start', maxChars),
      parsed,
      text,
    }
  }
  if (toolName === 'cdp_close' && parsed && Array.isArray(parsed.failed) && parsed.failed.length > 0) {
    return {
      failureKind: 'close-failure',
      message: `cdp_close could not close ${parsed.failed.length} tab(s)`,
      parsed,
      text,
    }
  }
  return null
}

const sleepSync = (ms) => {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    /* fall through: the next retry still works */
  }
}

/**
 * Read/write one incident at a time. A lock file keeps two DSH Hosts that share
 * this plugin from overwriting each other's incident while they append errors.
 */
function withLock(directory, callback) {
  const lockPath = join(directory, '.lock')
  const deadline = Date.now() + LOCK_TIMEOUT_MS
  let fd = null
  for (;;) {
    try {
      fd = openSync(lockPath, 'wx')
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      if (Date.now() >= deadline) {
        // A crashed writer can leave its lock behind. Remove only a clearly old
        // lock, then make one last attempt.
        try {
          if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath)
        } catch { /* the other writer may have released it */ }
        try {
          fd = openSync(lockPath, 'wx')
          break
        } catch (retryErr) {
          if (retryErr?.code === 'EEXIST') throw new Error('timed out waiting for the CDP error log lock')
          throw retryErr
        }
      }
      sleepSync(10)
    }
  }
  try {
    return callback()
  } finally {
    if (fd !== null) {
      try { closeSync(fd) } catch { /* already closed */ }
      try { unlinkSync(lockPath) } catch { /* someone else removed the stale lock */ }
    }
  }
}

export class CdpErrorLog {
  constructor({
    directory = errorLogDirectory(),
    now = () => Date.now(),
    pluginVersion = readPluginVersion(),
    maxChars = DEFAULT_MAX_CHARS,
    windowMs = ERROR_LOG_WINDOW_MS,
  } = {}) {
    this.directory = directory
    this.now = now
    this.pluginVersion = pluginVersion
    this.maxChars = maxChars
    this.windowMs = windowMs
    /** sessionId -> Map(errorId, { filePath, turn, afterSeq, errorId }) */
    this.pendingAfter = new Map()
    this.warned = false
  }

  warn(err) {
    // One warning line per host session; a rejected file write should not flood logs.
    if (this.warned) return
    this.warned = true
    console.warn(`[dsh-conversation-browser] could not write CDP error log: ${err?.message ?? err}`)
  }

  /**
   * Feed every committed session event. Only tool/result, assistant/message,
   * turn/end and session life-cycle events matter here.
   */
  observe(session, event) {
    try {
      const sessionId = String(session?.id ?? '')
      if (!sessionId || !event || typeof event !== 'object') return
      if (event.type === 'tool/result') {
        this.observeToolResult(session, event)
        return
      }
      if (event.type === 'assistant/message') {
        this.captureAfterThoughts(sessionId, event)
        return
      }
      if (event.type === 'turn/end') {
        this.failPendingAfter(sessionId, event.data?.turn, 'the turn ended before another assistant message')
        return
      }
      if (event.type === 'session/disposed') {
        this.failAllPending(sessionId, 'the session was disposed before another assistant message')
      }
    } catch (err) {
      this.warn(err)
    }
  }

  observeToolResult(session, event) {
    const sessionId = String(session?.id ?? '')
    const callId = event.data?.message?.toolCallId
    if (!callId) return
    let events
    try {
      events = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
    } catch {
      events = []
    }
    const { call, assistant } = locateCall(events, callId)
    const toolName = call?.data?.name ?? assistant?.data?.message?.content
      ?.find?.((block) => block?.type === 'tool-call' && block.id === callId)?.name
    if (typeof toolName !== 'string' || !toolName.startsWith('cdp_')) return

    const failure = cdpFailureOf(toolName, event.data?.message, event, this.maxChars)
    if (!failure) return

    const rawArguments = call?.data?.arguments
    let args
    if (typeof rawArguments === 'string') {
      try { args = JSON.parse(rawArguments) } catch { args = rawArguments }
    } else {
      args = assistant?.data?.message?.content
        ?.find?.((block) => block?.type === 'tool-call' && block.id === callId)?.arguments
      if (typeof args === 'string') {
        try { args = JSON.parse(args) } catch { /* keep the raw string */ }
      }
    }
    const boundedArgs = clipJson(args ?? null, this.maxChars)
    const boundedValue = clipJson(failure.parsed ?? null, this.maxChars)
    const host = typeof args?.host === 'string' ? args.host : '127.0.0.1'
    const explicitPort = Number(args?.port)
    const port = Number.isInteger(explicitPort) && explicitPort > 0
      ? explicitPort
      : readSessionBrowserPort(sessionId)

    const now = this.now()
    const errorId = `err-${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const record = {
      id: errorId,
      recordedAt: iso(now),
      eventTime: Number.isFinite(event.time) ? iso(event.time) : null,
      failureKind: failure.failureKind,
      message: failure.message,
      session: {
        id: sessionId,
        title: sessionTitle(events),
      },
      tool: {
        name: toolName,
        callId,
        turn: event.data?.turn ?? null,
        step: event.data?.step ?? null,
        arguments: boundedArgs.value,
        ...(boundedArgs.truncated ? { argumentsTruncated: true } : {}),
      },
      error: {
        message: failure.message,
        name: event.data?.error?.name ?? null,
        code: event.data?.error?.code ?? null,
        reason: event.data?.error?.reason ?? null,
      },
      browser: {
        host,
        port: port ?? null,
        dedicated: !(Number.isInteger(explicitPort) && explicitPort > 0),
      },
      result: {
        isError: event.data?.message?.isError === true,
        text: clipText(failure.text, this.maxChars),
        value: boundedValue.value,
        ...(boundedValue.truncated ? { valueTruncated: true } : {}),
      },
      userRequest: latestUserRequest(events, this.maxChars),
      thoughtBefore: assistant
        ? { status: 'captured', ...speechPart(assistant, this.maxChars) }
        : { status: 'unavailable', reason: 'no assistant message with this tool call was found in the session log' },
      thoughtAfter: {
        status: 'pending',
        note: 'waiting for the next assistant message in this turn',
      },
      afterCapturedAt: null,
    }

    const pending = this.appendError(record, now)
    if (!pending) return
    let entries = this.pendingAfter.get(sessionId)
    if (!entries) {
      entries = new Map()
      this.pendingAfter.set(sessionId, entries)
    }
    entries.set(errorId, {
      errorId,
      filePath: pending.filePath,
      turn: record.tool.turn,
      afterSeq: event.seq,
    })
  }

  /** Create or extend the 24-hour incident and return its path. */
  appendError(record, now) {
    let result = null
    try {
      mkdirSync(this.directory, { recursive: true })
      result = withLock(this.directory, () => {
        const active = this.activeIncident(now)
        let filePath
        let data
        if (active) {
          filePath = active.filePath
          data = active.data
        } else {
          filePath = this.newIncidentPath(now)
          data = {
            format: ERROR_LOG_FORMAT,
            version: 1,
            incidentId: filePath.replace(/^.*[\\/]/u, '').replace(/\.json$/u, ''),
            startedAt: iso(now),
            expiresAt: iso(now + this.windowMs),
            windowHours: this.windowMs / (60 * 60 * 1000),
            notes: [
              'All CDP errors in this file arrived within 24 hours of startedAt; the next error after expiresAt starts a new incident file.',
              'thoughtBefore is the assistant step that issued the failing tool call. thoughtAfter is the next assistant step in the same turn, captured when it arrives.',
              `Long strings are clipped to ${this.maxChars} characters; clipped values carry a visible truncation marker.`,
              'Review the file before sharing it: it contains tool arguments, error text, the latest user request and model reasoning from this conversation.',
            ],
            plugin: { name: 'dsh-conversation-browser', version: this.pluginVersion },
            runtime: { node: process.version, platform: process.platform, arch: process.arch },
            errors: [],
          }
        }
        data.updatedAt = iso(now)
        data.errors.push(record)
        writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`)
        return { filePath }
      })
    } catch (err) {
      this.warn(err)
      return null
    }
    return result
  }

  activeIncident(now) {
    let names
    try {
      names = readdirSync(this.directory)
    } catch {
      return null
    }
    const files = names
      .filter((name) => /^incident-.*\.json$/u.test(name))
      .sort()
      .reverse()
    for (const name of files) {
      const filePath = join(this.directory, name)
      let data
      try {
        data = JSON.parse(readFileSync(filePath, 'utf8'))
      } catch {
        continue
      }
      if (data?.format !== ERROR_LOG_FORMAT || !Array.isArray(data.errors)) continue
      const startedAt = Date.parse(data.startedAt)
      if (!Number.isFinite(startedAt)) continue
      if (now < startedAt + this.windowMs) return { filePath, data }
      // Files are named/sorted by start time; if the newest valid one is
      // expired, every older incident is expired too.
      return null
    }
    return null
  }

  newIncidentPath(now) {
    const base = `incident-${iso(now).replace(/[:.]/gu, '-')}`
    let candidate = join(this.directory, `${base}.json`)
    let suffix = 2
    while (existsSync(candidate)) {
      candidate = join(this.directory, `${base}-${suffix++}.json`)
    }
    return candidate
  }

  captureAfterThoughts(sessionId, event) {
    const entries = this.pendingAfter.get(sessionId)
    if (!entries?.size) return
    const turn = event.data?.turn
    for (const [errorId, pending] of [...entries]) {
      if (typeof pending.turn === 'number' && typeof turn === 'number' && pending.turn !== turn) continue
      if (Number.isFinite(pending.afterSeq) && Number.isFinite(event.seq) && event.seq <= pending.afterSeq) continue
      const thoughtAfter = { status: 'captured', ...speechPart(event, this.maxChars) }
      if (this.updateAfterThought(pending.filePath, errorId, thoughtAfter)) entries.delete(errorId)
    }
    if (entries.size === 0) this.pendingAfter.delete(sessionId)
  }

  failPendingAfter(sessionId, turn, reason) {
    const entries = this.pendingAfter.get(sessionId)
    if (!entries?.size) return
    for (const [errorId, pending] of [...entries]) {
      if (typeof turn === 'number' && typeof pending.turn === 'number' && pending.turn !== turn) continue
      if (this.updateAfterThought(pending.filePath, errorId, { status: 'unavailable', reason })) entries.delete(errorId)
    }
    if (entries.size === 0) this.pendingAfter.delete(sessionId)
  }

  failAllPending(sessionId, reason) {
    const entries = this.pendingAfter.get(sessionId)
    if (!entries?.size) return
    for (const [errorId, pending] of [...entries]) {
      this.updateAfterThought(pending.filePath, errorId, { status: 'unavailable', reason })
    }
    this.pendingAfter.delete(sessionId)
  }

  updateAfterThought(filePath, errorId, thoughtAfter) {
    try {
      return withLock(this.directory, () => {
        let data
        try {
          data = JSON.parse(readFileSync(filePath, 'utf8'))
        } catch (err) {
          if (err?.code === 'ENOENT') return false
          throw err
        }
        const record = Array.isArray(data?.errors)
          ? data.errors.find((item) => item?.id === errorId)
          : null
        if (!record) return false
        record.thoughtAfter = thoughtAfter
        record.afterCapturedAt = iso(this.now())
        data.updatedAt = iso(this.now())
        writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`)
        return true
      })
    } catch (err) {
      this.warn(err)
      return false
    }
  }
}

/** Register the session-event logger; returning the instance helps tests. */
export function installErrorLogging(ctx, options = {}) {
  const log = new CdpErrorLog(options)
  const disposeEvents = ctx.on('session/event', (session, event) => {
    log.observe(session, event)
  })
  const disposeSessions = typeof ctx.on === 'function'
    ? ctx.on('session/disposed', (session) => {
        log.observe(session, { type: 'session/disposed' })
      })
    : undefined
  return {
    log,
    dispose: () => {
      if (typeof disposeEvents === 'function') disposeEvents()
      if (typeof disposeSessions === 'function') disposeSessions()
    },
  }
}
