#!/usr/bin/env node
// CLI over the same code the cdp_* tools use: list pages, close tabs.
//
// It exists for the human side of the dev loop (and for shells without the
// harness). The agent should prefer the cdp_status / cdp_close tools — this
// script imports dsh/cdp.js, so there is only one implementation.
// It has no conversation context: `list` and `close` see tabs owned by every
// conversation. Agents must use the conversation-scoped tools instead.
//
// Usage
//   node cdp-tabs.mjs                            list pages, flag duplicate urls
//   node cdp-tabs.mjs list --url 5173
//   node cdp-tabs.mjs close --url 5173 --keep 1  keep the last match, close the rest
//   node cdp-tabs.mjs close --url 5173           close every match
//   node cdp-tabs.mjs close --id ABCD...         close one target
//   node cdp-tabs.mjs close --url 5173 --dry-run show what would close
//
// Options: --host <h> (default 127.0.0.1), --port <n> (default $DSH_CDP_PORT or 7311)
import process from 'node:process'
import { DEFAULTS, closeTarget, targets } from './dsh/cdp.js'

const opts = {
  host: DEFAULTS.host,
  port: Number(process.env.DSH_CDP_PORT || DEFAULTS.port),
  url: null,
  ids: [],
  keep: 0,
  dry: false,
}
let cmd = 'list'

function usage() {
  console.log(`usage:
  node cdp-tabs.mjs [list] [--url <substr>] [--host h] [--port n]
  node cdp-tabs.mjs close (--url <substr> | --id <targetId>...) [--keep n] [--dry-run] [--port n]`)
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]
  if (a === 'list' || a === 'close') cmd = a
  else if (a === '--url') opts.url = argv[++i]
  else if (a === '--id') opts.ids.push(argv[++i])
  else if (a === '--keep') opts.keep = Number(argv[++i])
  else if (a === '--port') opts.port = Number(argv[++i])
  else if (a === '--host') opts.host = argv[++i]
  else if (a === '--dry-run' || a === '-n') opts.dry = true
  else if (a === '--help' || a === '-h') { usage(); process.exit(0) }
  else { console.error(`unknown argument: ${a}`); usage(); process.exit(2) }
}

const hp = { host: opts.host, port: opts.port }
const matches = (t) =>
  t.type === 'page' && (!opts.url || (t.url ?? '').toLowerCase().includes(opts.url.toLowerCase()))

async function list() {
  let all
  try {
    all = await targets(hp)
  } catch (err) {
    console.error(err.message)
    process.exit(1)
  }
  const hit = all.filter(matches)
  for (const t of hit) {
    console.log(`${t.id}  ${String(t.title || '').slice(0, 24).padEnd(24)}  ${t.url}`)
  }
  const by = new Map()
  for (const t of hit) by.set(t.url, [...(by.get(t.url) ?? []), t.id])
  const dup = [...by.entries()].filter(([, ids]) => ids.length > 1)
  if (dup.length) {
    console.log('')
    for (const [url, ids] of dup) console.log(`! ${ids.length} tabs share ${url}`)
    console.log('  -> node cdp-tabs.mjs close --url <url> --keep 1')
  }
  return hit
}

if (cmd === 'list') {
  const hit = await list()
  if (!hit.length) console.log(`(no page matches${opts.url ? ` "${opts.url}"` : ''})`)
  process.exit(0)
}

let victims = []
if (opts.ids.length) {
  victims = opts.ids.map((id) => ({ id, url: '' }))
} else if (opts.url) {
  const hit = await list()
  victims = opts.keep > 0 ? hit.slice(0, Math.max(0, hit.length - opts.keep)) : hit
} else {
  console.error('close needs --url <substr> or --id <targetId>')
  usage()
  process.exit(2)
}

if (!victims.length) {
  console.log('nothing to close')
  process.exit(0)
}
let failed = 0
for (const t of victims) {
  if (opts.dry) { console.log(`would close ${t.id}  ${t.url || ''}`); continue }
  const ok = await closeTarget(t.id, hp)
  console.log(`${ok ? 'closed' : 'FAILED'} ${t.id}  ${t.url || ''}`)
  if (!ok) failed++
}
process.exit(failed ? 1 : 0)
