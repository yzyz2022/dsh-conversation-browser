// Ordered batch of browser operations on ONE page/CDP connection. This is the
// token-saving counterpart to calling cdp_eval / cdp_click / ... one tool call
// per operation; it also carries the CLI-style read-page / snapshot / click /
// fill helpers and saved-script support.
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
  buildScriptExpression, hostSleep, installScriptHelpers, installWaitHelper, runChecks, savePng,
} from './cdp.js'
import { boundValue, clipText } from './bounds.js'

// ---------------------------------------------------------------------------
// Page-side read-page extractor. Injected with toString(), so browser globals
// only. The title is prepended as an H1 like the CLI's read-page.
// ---------------------------------------------------------------------------
function __dshReadPage(selector) {
  const root = selector
    ? document.querySelector(selector)
    : (document.querySelector('article') || document.querySelector('main') ||
       document.querySelector('[role="main"]') || document.body)
  if (!root) throw new Error('no element matches ' + selector)
  const clone = root.cloneNode(true)
  clone.querySelectorAll(
    'script,style,noscript,template,svg,canvas,iframe,nav,footer,aside,form,[hidden],[aria-hidden="true"]'
  ).forEach((el) => el.remove())
  const out = []
  const squash = (s) => String(s || '').replace(/\s+/gu, ' ').trim()
  const walk = (node) => {
    if (node.nodeType === 3) {
      const text = String(node.nodeValue || '').replace(/\s+/gu, ' ')
      if (text.trim()) out.push(text)
      return
    }
    if (node.nodeType !== 1) return
    const tag = node.tagName.toLowerCase()
    if (tag === 'br') { out.push('\n'); return }
    if (tag === 'img') {
      const alt = (node.getAttribute('alt') || '').trim()
      if (alt) out.push('[image: ' + alt + ']')
      return
    }
    if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
      const text = squash(node.textContent)
      if (text) out.push('\n\n' + '#'.repeat(Number(tag[1])) + ' ' + text + '\n\n')
      return
    }
    if (tag === 'ul' || tag === 'ol') {
      out.push('\n')
      for (const child of node.children) walk(child)
      out.push('\n')
      return
    }
    if (tag === 'li') {
      const ordered = node.parentElement && node.parentElement.tagName.toLowerCase() === 'ol'
      let marker = '- '
      if (ordered) {
        const siblings = Array.from(node.parentElement.children).filter((el) => el.tagName === 'LI')
        marker = (siblings.indexOf(node) + 1) + '. '
      }
      out.push('\n' + marker)
      for (const child of node.childNodes) walk(child)
      return
    }
    if (tag === 'pre') {
      const code = String(node.textContent || '').replace(/\n+$/u, '')
      if (code.trim()) out.push('\n\n```\n' + code + '\n```\n\n')
      return
    }
    if (tag === 'code') {
      const text = squash(node.textContent)
      if (text) out.push('`' + text + '`')
      return
    }
    if (tag === 'a') {
      const href = node.getAttribute('href') || ''
      const text = squash(node.textContent)
      if (href && href.length <= 300 && !/^(javascript:|#)/iu.test(href)) {
        out.push('[' + (text || href) + '](' + href + ')')
      } else if (text) {
        out.push(text)
      }
      return
    }
    if (tag === 'blockquote') {
      out.push('\n\n> ')
      for (const child of node.childNodes) walk(child)
      out.push('\n\n')
      return
    }
    if (tag === 'table') {
      for (const row of Array.from(node.querySelectorAll('tr'))) {
        const cells = Array.from(row.children).map((cell) => squash(cell.textContent))
        if (cells.length) out.push('\n| ' + cells.join(' | ') + ' |')
      }
      out.push('\n')
      return
    }
    if (tag === 'p' || tag === 'div' || tag === 'section' || tag === 'article' || tag === 'main' ||
        tag === 'header' || tag === 'figure' || tag === 'figcaption' || tag === 'dl' || tag === 'dt' ||
        tag === 'dd' || tag === 'details' || tag === 'summary') {
      out.push('\n\n')
      for (const child of node.childNodes) walk(child)
      out.push('\n\n')
      return
    }
    for (const child of node.childNodes) walk(child)
  }
  walk(clone)
  const text = out.join('')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n{3,}/gu, '\n\n')
    .trim()
  const title = squash(document.title)
  return (title ? '# ' + title + '\n\n' : '') + text
}

// ---------------------------------------------------------------------------
// Accessibility tree outline, ported from chrome-devtools-cli's compact mode:
// wrapper nodes are flattened, InlineTextBox fragments dropped, and text that
// only repeats its parent's name removed.
// ---------------------------------------------------------------------------
export function formatAxTree(nodes) {
  if (!Array.isArray(nodes)) return ''
  const byId = new Map()
  for (const node of nodes) {
    if (node && typeof node.nodeId === 'string') byId.set(node.nodeId, node)
  }
  const roleOf = (node) => node?.role?.value ?? ''
  const nameOf = (node) => node?.name?.value ?? ''
  const childrenOf = (node) => (Array.isArray(node?.childIds)
    ? node.childIds.map((id) => byId.get(id)).filter(Boolean)
    : [])
  const isPassThrough = (node) => node?.ignored === true ||
    ['none', 'generic', 'Ignored', ''].includes(roleOf(node)) ||
    (roleOf(node) === 'StaticText' && !nameOf(node))
  const visibleChildren = (node) => {
    const result = []
    const stack = childrenOf(node).reverse()
    const visited = new Set()
    while (stack.length) {
      const child = stack.pop()
      const id = child.nodeId
      if (visited.has(id) || roleOf(child) === 'InlineTextBox') continue
      visited.add(id)
      if (isPassThrough(child)) {
        const kids = childrenOf(child)
        for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i])
      } else {
        result.push(child)
      }
    }
    return result
  }
  const squash = (text) => String(text ?? '').replace(/\s+/gu, ' ').trim()
  const spells = (texts, name) => {
    const target = squash(name)
    let rest = target
    let first = true
    let gap = false
    for (const raw of texts) {
      gap = gap || /^\s/u.test(raw)
      const words = squash(raw)
      if (!words) continue
      if (!first) {
        if (rest.startsWith(' ')) rest = rest.slice(1)
        else if (gap) return false
      }
      if (!rest.startsWith(words)) return false
      rest = rest.slice(words.length)
      gap = /\s$/u.test(raw)
      first = false
    }
    return rest.length === 0
  }
  const onlyRepeat = (kids, parentName) => {
    if (kids.length === 0) return false
    const allLeafText = kids.every((kid) => roleOf(kid) === 'StaticText' && visibleChildren(kid).length === 0)
    if (!allLeafText) return false
    return spells(kids.map(nameOf), parentName)
  }

  const lines = []
  const seen = new Set()
  for (const root of nodes) {
    if (!root || typeof root.nodeId !== 'string') continue
    if (typeof root.parentId === 'string' && byId.has(root.parentId)) continue
    const stack = [[root, 0]]
    while (stack.length) {
      const [node, depth] = stack.pop()
      const id = node.nodeId
      if (seen.has(id) || roleOf(node) === 'InlineTextBox') continue
      seen.add(id)
      if (isPassThrough(node)) {
        const kids = childrenOf(node)
        for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], depth])
        continue
      }
      const role = roleOf(node)
      const name = nameOf(node)
      const indent = '  '.repeat(depth)
      if (role === 'StaticText') lines.push(`${indent}${JSON.stringify(name)} #${id}`)
      else if (!name) lines.push(`${indent}[${role}] #${id}`)
      else lines.push(`${indent}[${role}] ${JSON.stringify(name)} #${id}`)
      const kids = visibleChildren(node)
      if (name && onlyRepeat(kids, name)) continue
      for (let i = kids.length - 1; i >= 0; i--) stack.push([kids[i], depth + 1])
    }
  }
  return lines.length ? lines.join('\n') + '\n' : ''
}

async function readPage(page, selector) {
  const source = `(() => { ${__dshReadPage.toString()}; return __dshReadPage(${JSON.stringify(selector ?? null)}); })()`
  return page.evaluate(source, { timeoutMs: 20000 })
}

async function snapshotPage(page) {
  await page.send('Accessibility.enable').catch(() => {})
  const result = await page.send('Accessibility.getFullAXTree', {}, 20000)
  return formatAxTree(result?.nodes)
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------
const asNumber = (value, what) => {
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`${what} must be a number`)
  return n
}
const requireString = (value, message) => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(message)
  return value
}
const optionalTimeout = (step) => {
  const n = Number(step?.timeoutMs)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

async function waitFor(page, step, signal) {
  const timeoutMs = optionalTimeout(step) ?? 10000
  const started = Date.now()
  let check
  let description
  if (typeof step.expression === 'string' && step.expression.trim()) {
    description = 'expression ' + clipText(step.expression, 120)
    check = () => page.evaluate(step.expression)
  } else if (typeof step.selector === 'string' && step.selector) {
    description = 'selector ' + JSON.stringify(step.selector)
    check = () => page.evaluate(`!!document.querySelector(${JSON.stringify(step.selector)})`)
  } else if (step.text !== undefined && String(step.text).length) {
    const text = String(step.text)
    description = 'text ' + JSON.stringify(text)
    check = () => page.evaluate(`(() => { const b = document.body; return !!b && (b.innerText || '').includes(${JSON.stringify(text)}); })()`)
  } else {
    throw new Error('waitFor needs selector, text, or expression')
  }
  for (;;) {
    if (await check()) return undefined
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`waitFor ${description} timed out after ${timeoutMs}ms`)
    }
    await hostSleep(100, signal)
  }
}

async function runEval(page, step) {
  const hasFile = typeof step.file === 'string' && step.file.length > 0
  const hasExpression = typeof step.expression === 'string' && step.expression.length > 0
  if (hasFile && hasExpression) throw new Error('eval takes either expression or file, not both')
  if (!hasFile && !hasExpression) throw new Error('eval needs expression or file')
  const timeoutMs = optionalTimeout(step)
  if (hasFile) {
    await installWaitHelper(page).catch(() => null)
    await installScriptHelpers(page).catch(() => null)
    const file = resolve(step.file)
    let code
    try {
      code = await readFile(file, 'utf8')
    } catch (err) {
      throw new Error(`cannot read script ${file}: ${err.message}`)
    }
    const args = step.args && typeof step.args === 'object' && !Array.isArray(step.args) ? step.args : {}
    const expression = buildScriptExpression(code, args, { filename: file })
    return page.evaluate(expression, { awaitPromise: true, timeoutMs })
  }
  if (/\b__cdpWait\b/u.test(step.expression)) await installWaitHelper(page).catch(() => null)
  return page.evaluate(step.expression, {
    awaitPromise: step.awaitPromise !== false,
    timeoutMs,
  })
}

async function runStep(page, step, signal) {
  if (!step || typeof step !== 'object') throw new Error('each step must be an object')
  switch (step.op) {
    case 'eval':
      return runEval(page, step)
    case 'click':
      return page.click(requireString(step.selector, 'click needs selector'))
    case 'fill': {
      const selector = requireString(step.selector, 'fill needs selector')
      if (!Object.prototype.hasOwnProperty.call(step, 'value')) throw new Error('fill needs value')
      return page.fill(selector, step.value)
    }
    case 'type': {
      if (step.text === undefined) throw new Error('type needs text')
      if (typeof step.selector === 'string' && step.selector) await page.focus(step.selector)
      await page.type(String(step.text))
      return undefined
    }
    case 'press': {
      if (step.key === undefined) throw new Error('press needs key')
      if (typeof step.selector === 'string' && step.selector) await page.focus(step.selector)
      await page.press(String(step.key))
      return undefined
    }
    case 'hover':
      return page.hover(requireString(step.selector, 'hover needs selector'))
    case 'clickAt':
      return await page.clickXY(asNumber(step.x, 'clickAt x'), asNumber(step.y, 'clickAt y'))
    case 'goto':
      await page.navigate(requireString(step.url, 'goto needs url'), { settleMs: 0 })
      return undefined
    case 'reload': {
      await page.send('Page.enable')
      const loaded = page.once('Page.loadEventFired', 30000).catch(() => null)
      await page.send('Page.reload', {})
      await loaded
      return undefined
    }
    case 'wait':
      await hostSleep(Math.max(0, asNumber(step.ms ?? 0, 'wait ms')), signal)
      return undefined
    case 'waitFor':
      return waitFor(page, step, signal)
    case 'read':
      return readPage(page, step.selector)
    case 'snapshot':
      return snapshotPage(page)
    case 'assert': {
      if (!Array.isArray(step.checks) || step.checks.length === 0) {
        throw new Error('assert needs a non-empty checks array')
      }
      const { results } = await runChecks(page, step.checks, { capture: false })
      return {
        passed: results.filter((r) => r.ok).length,
        failed: results.filter((r) => !r.ok).length,
        total: results.length,
        results,
      }
    }
    case 'shot': {
      const png = step.fullPage ? await page.screenshotFullPage() : await page.screenshot()
      return savePng(png, step.savePath)
    }
    default:
      throw new Error(`unknown op ${JSON.stringify(step.op)}`)
  }
}

/**
 * Run steps in order. Thrown step errors stop the batch by default; earlier
 * results are still returned. A failed step is a normal result (ok:false), not
 * a thrown tool error, so the model can see what already happened.
 */
export async function runBatch(page, steps, { maxChars = 8000, stopOnError = true, signal } = {}) {
  if (!Array.isArray(steps) || steps.length === 0) throw new Error('steps must be a non-empty array')
  const batchMax = maxChars === 0 ? 0 : Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Number(maxChars) : 8000
  const results = []
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    try {
      const value = await runStep(page, step, signal)
      const waitMs = Number(step?.waitMs)
      if (Number.isFinite(waitMs) && waitMs > 0) await hostSleep(waitMs, signal)
      const item = { ok: true }
      if (value !== undefined) {
        const stepMax = step?.maxChars === undefined
          ? batchMax
          : step.maxChars === 0 ? 0 : Number.isFinite(Number(step.maxChars)) && Number(step.maxChars) > 0 ? Number(step.maxChars) : batchMax
        const bound = await boundValue(value, stepMax, { prefix: 'dsh-cdp-step' })
        item.value = bound.value
        if (bound.truncated) {
          item.truncated = bound.truncated
          if (bound.full) item.full = bound.full
        }
      }
      results.push(item)
    } catch (err) {
      const error = clipText(err?.message ?? String(err), 2000)
      if (stopOnError) {
        const failure = { ok: false, failedAt: i, error }
        if (typeof step?.name === 'string' && step.name) failure.name = step.name
        failure.results = results
        return failure
      }
      const item = { ok: false, error }
      if (typeof step?.name === 'string' && step.name) item.name = step.name
      results.push(item)
    }
  }
  return { ok: results.every((r) => r.ok !== false), results }
}
